#!/usr/bin/env python3
"""Teste de resiliência: evento inválido vai para a DLQ e um evento válido é reprocessado.

No monólito (AVXAE), "reprocessado" precisa de evidência do RabbitMQ: capturamos
os contadores da fila ``monolith.chat-messages.v2`` antes de publicar o evento
válido e só confirmamos quando o consumidor entrega/ack a mensagem (ou quando a
fila que ficou pendente volta a drenar). Não basta o nome do serviço.
"""
import base64
import json
import os
import sys
import time
from pathlib import Path

import requests

SLUG = sys.argv[1]
ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "reports" / "drills"
OUT.mkdir(parents=True, exist_ok=True)
KONG = os.environ.get("KONG_URL", "http://localhost:8000")
MGMT = os.environ.get("RABBITMQ_MGMT_URL", "http://127.0.0.1:15672")
AUTH = ("raiji", "raiji123")
if SLUG.startswith("avxae"):
    QUEUE = "monolith.chat-messages.v2"
    DLQ = "monolith.chat-messages.v2.dlq"
    EXCHANGE = "raiji.chat"
    ROUTING = "message.created"
else:
    QUEUE = "chat.ride-events"
    DLQ = f"{QUEUE}.dlq"
    EXCHANGE = "raiji.rides"
    ROUTING = "ride.created"
RIDE = f"dlq-{int(time.time())}"

steps = []


def token():
    r = requests.post(
        f"{KONG}/realms/raiji/protocol/openid-connect/token",
        data={"grant_type": "password", "client_id": "raiji-api", "username": "teste", "password": "teste123"},
        timeout=10,
    )
    r.raise_for_status()
    return r.json()["access_token"]


def queue_state(queue: str) -> dict:
    """Contadores da fila pela API de gestão do RabbitMQ."""
    response = requests.get(f"{MGMT}/api/queues/%2F/{queue}", auth=AUTH, timeout=10)
    response.raise_for_status()
    data = response.json()
    stats = data.get("message_stats") or {}
    return {
        "messages": int(data.get("messages") or 0),
        "consumers": int(data.get("consumers") or 0),
        "publish": int(stats.get("publish") or 0),
        "deliver": int(stats.get("deliver") or 0),
        "deliver_get": int(stats.get("deliver_get") or 0),
        "ack": int(stats.get("ack") or 0),
    }


def wait_for_processing(before: dict, timeout: float = 20.0) -> dict:
    """Espera o consumidor processar a mensagem publicada e devolve a evidência."""
    deadline = time.monotonic() + timeout
    saw_pending = before["messages"] > 0
    last = before
    while time.monotonic() < deadline:
        last = queue_state(QUEUE)
        if last["messages"] > before["messages"]:
            saw_pending = True
        published = last["publish"] > before["publish"]
        consumed = (
            last["ack"] > before["ack"]
            or last["deliver"] > before["deliver"]
            or last["deliver_get"] > before["deliver_get"]
        )
        # Evidência principal: a mensagem foi entregue/ackada e a fila não
        # acumulou. Fallback: vimos a mensagem pendente e a fila drenou.
        if published and consumed and last["messages"] <= before["messages"]:
            return last
        if published and saw_pending and last["messages"] == 0:
            return last
        time.sleep(0.25)
    raise RuntimeError(
        "evento válido não foi processado pelo consumidor: "
        f"fila {QUEUE}, antes={before}, depois={last} (consumers={last['consumers']})"
    )


def publish(payload: str):
    requests.post(
        f"{MGMT}/api/exchanges/%2F/{EXCHANGE}/publish",
        auth=AUTH,
        json={"properties": {}, "routing_key": ROUTING, "payload": payload, "payload_encoding": "string"},
        timeout=10,
    ).raise_for_status()


def main():
    jwt = token()
    # O "sub" vem do próprio token: o CI do chat não sobe o monólito, então /api/me não existe aqui.
    payload = jwt.split(".")[1]
    sub = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["sub"]

    purged = requests.delete(f"{MGMT}/api/queues/%2F/{DLQ}/contents", auth=AUTH, timeout=10)
    if purged.status_code not in (200, 204):
        raise RuntimeError(f"não foi possível limpar a DLQ {DLQ}: HTTP {purged.status_code}")

    if SLUG.startswith("avxae"):
        invalid = "{invalido"
    else:
        invalid = json.dumps({"type": "ride.created", "rideId": RIDE, "driverId": sub, "passengerIds": "invalido"})
    publish(invalid)
    steps.append(("1. Evento inválido publicado", "OK"))

    dead = None
    for _ in range(30):
        response = requests.post(
            f"{MGMT}/api/queues/%2F/{DLQ}/get",
            auth=AUTH,
            json={"count": 10, "ackmode": "ack_requeue_false", "encoding": "auto"},
            timeout=10,
        )
        response.raise_for_status()
        for item in response.json():
            payload = item["payload"]
            if SLUG.startswith("avxae"):
                if payload == invalid:
                    dead = payload
                    break
                continue
            try:
                parsed = json.loads(payload)
            except json.JSONDecodeError:
                continue
            if parsed.get("rideId") == RIDE:
                dead = parsed
                break
        if dead:
            break
        time.sleep(0.5)
    if not dead:
        raise RuntimeError("evento inválido não chegou à DLQ")
    steps.append(("2. Evento retido na DLQ", f"OK — {DLQ}"))

    if SLUG.startswith("avxae"):
        valid = {"conversationId": RIDE, "senderId": sub, "title": "E2E", "preview": "ok", "recipientIds": []}
    else:
        valid = {"type": "ride.created", "rideId": RIDE, "driverId": sub, "passengerIds": []}

    if SLUG.startswith("avxae"):
        # Evidência objetiva do reprocessamento: contadores da fila antes/depois.
        before = queue_state(QUEUE)
        publish(json.dumps(valid))
        steps.append(("3. Evento válido republicado", "OK"))
        after = wait_for_processing(before)
        steps.append((
            "4. Reprocessamento confirmado",
            f"OK — fila {QUEUE}: ack {before['ack']}→{after['ack']}, "
            f"deliver {before['deliver']}→{after['deliver']}, mensagens {before['messages']}→{after['messages']}",
        ))
    else:
        publish(json.dumps(valid))
        steps.append(("3. Evento válido republicado", "OK"))
        ok = False
        for _ in range(30):
            r = requests.get(
                f"{KONG}/chat/conversations/by-ride/{RIDE}",
                headers={"Authorization": f"Bearer {jwt}"},
                timeout=10,
            )
            if r.status_code == 200:
                ok = True
                break
            time.sleep(0.5)
        if not ok:
            raise RuntimeError("evento válido não foi reprocessado pelo chat")
        steps.append(("4. Reprocessamento confirmado", "OK"))

    rows = "".join(f"<tr><td>{a}</td><td class='ok'>{b}</td></tr>" for a, b in steps)
    html = f"""<!doctype html><html lang="pt-BR"><meta charset="utf-8">
<title>Mensageria / DLQ — {SLUG}</title>
<style>body{{font-family:system-ui,Arial,sans-serif;margin:2rem;max-width:900px}}
table{{border-collapse:collapse;width:100%}}td,th{{border:1px solid #d1d5db;padding:.6rem;text-align:left}}
.ok{{color:#047857}}</style>
<p><a href="index.html">← Voltar ao índice</a></p>
<h1>Teste de Mensageria — DLQ e reprocessamento</h1>
<p><strong>Serviço:</strong> {SLUG}</p>
<table><tr><th>Etapa</th><th>Resultado</th></tr>{rows}</table>
<p>Evento de teste: <code>{RIDE}</code>. A DLQ usada foi <code>{DLQ}</code>; a mensagem inválida foi retirada e uma válida foi republicada no exchange <code>{EXCHANGE}</code> (routing key <code>{ROUTING}</code>).</p>
</html>"""
    (OUT / f"{SLUG}_dlq.html").write_text(html, encoding="utf-8")
    print(f"{SLUG}: DLQ + reprocessamento OK")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        rows = "".join(f"<tr><td>{a}</td><td>{b}</td></tr>" for a, b in steps)
        html = f"""<!doctype html><html><meta charset="utf-8"><title>DLQ — {SLUG}</title>
<p><a href="index.html">← Voltar</a></p><h1>Teste de Mensageria — falhou</h1>
<table>{rows}</table><p class="bad">{exc}</p></html>"""
        (OUT / f"{SLUG}_dlq.html").write_text(html, encoding="utf-8")
        print(f"{SLUG}: FALHOU — {exc}", file=sys.stderr)
        raise
