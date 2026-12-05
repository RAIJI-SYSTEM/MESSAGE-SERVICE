import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import auditRoutes from "../../src/modules/audit/audit.routes";
import { AuditEventModel } from "../../src/modules/audit/audit.model";
import { buildTestApp, USERS, type TestApp } from "../helpers/app";
import { clearDb, connectTestDb, disconnectTestDb } from "../helpers/db";

beforeAll(connectTestDb);
afterAll(disconnectTestDb);

let h: TestApp;

beforeEach(async () => {
  await clearDb();
  h = await buildTestApp(auditRoutes);
  h.as(USERS.ana);
});

afterEach(async () => {
  await h.app.close();
});

function event(overrides: Record<string, unknown> = {}) {
  return {
    method: "GET",
    path: "/conversations",
    status: 200,
    durationMs: 2,
    requestId: `req-${Math.random()}`,
    action: "HTTP_GET",
    at: new Date("2026-12-01T10:00:00.000Z"),
    ...overrides,
  };
}

describe("GET /audit/me", () => {
  it("lista apenas as ações do próprio usuário, mais recentes primeiro", async () => {
    await AuditEventModel.create([
      event({ actorSub: USERS.ana.id, action: "A", at: new Date("2026-12-01T10:00:00Z") }),
      event({ actorSub: USERS.ana.id, action: "B", at: new Date("2026-12-01T12:00:00Z") }),
      event({ actorSub: USERS.bruno.id, action: "C", at: new Date("2026-12-01T13:00:00Z") }),
    ]);

    const res = await h.app.inject({ method: "GET", url: "/audit/me?limit=10" });

    expect(res.statusCode).toBe(200);
    const body = res.json() as Array<{ action: string; actorSub: string }>;
    expect(body.map((row) => row.action)).toEqual(["B", "A"]);
    expect(body.every((row) => row.actorSub === USERS.ana.id)).toBe(true);
  });

  it("aplica limite válido e ignora limite inválido", async () => {
    await AuditEventModel.create([
      event({ actorSub: USERS.ana.id, action: "1" }),
      event({ actorSub: USERS.ana.id, action: "2" }),
      event({ actorSub: USERS.ana.id, action: "3" }),
    ]);

    const limited = await h.app.inject({ method: "GET", url: "/audit/me?limit=2" });
    expect(limited.statusCode).toBe(200);
    expect(limited.json<unknown[]>()).toHaveLength(2);

    const invalid = await h.app.inject({ method: "GET", url: "/audit/me?limit=abc" });
    expect(invalid.statusCode).toBe(200);
    expect(invalid.json<unknown[]>()).toHaveLength(3);
  });
});

describe("GET /audit/events", () => {
  it("bloqueia usuário comum (403)", async () => {
    const res = await h.app.inject({ method: "GET", url: "/audit/events" });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "forbidden" });
  });

  it("admin filtra por usuário, ação e intervalo de datas", async () => {
    h.as(USERS.admin);
    await AuditEventModel.create([
      event({ actorSub: "u1", action: "HTTP_GET", at: new Date("2026-12-01T10:00:00Z") }),
      event({ actorSub: "u1", action: "HTTP_POST", at: new Date("2026-12-02T10:00:00Z") }),
      event({ actorSub: "u2", action: "HTTP_GET", at: new Date("2026-12-03T10:00:00Z") }),
      event({ actorSub: "u1", action: "HTTP_GET", at: new Date("2026-12-04T10:00:00Z") }),
    ]);

    const res = await h.app.inject({
      method: "GET",
      url: "/audit/events?actorSub=u1&action=HTTP_GET&from=2026-12-03T00:00:00Z&limit=10",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as Array<{ actorSub: string; action: string; at: string }>;
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ actorSub: "u1", action: "HTTP_GET" });
  });

  it("admin sem filtros lista tudo e respeita o limite", async () => {
    h.as(USERS.admin);
    await AuditEventModel.create([
      event({ actorSub: "u1", action: "A" }),
      event({ actorSub: "u2", action: "B" }),
      event({ actorSub: "u3", action: "C" }),
    ]);

    const res = await h.app.inject({ method: "GET", url: "/audit/events?limit=2" });

    expect(res.statusCode).toBe(200);
    expect(res.json<unknown[]>()).toHaveLength(2);
  });
});
