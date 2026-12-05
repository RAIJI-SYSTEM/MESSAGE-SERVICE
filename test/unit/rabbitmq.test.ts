import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ConfirmChannel, ConsumeMessage } from "amqplib";
import type { FastifyBaseLogger } from "fastify";
import {
  createPublishEvent,
  handleMessage,
  consume,
  RETRY_HEADER,
  retryQueueName,
  type Consumer,
} from "../../src/plugins/rabbitmq";

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as FastifyBaseLogger;

function consumer(handler: Consumer["handle"]): Consumer {
  return {
    name: "teste",
    exchange: "raiji.test",
    queue: "chat.test",
    routingKey: "test.*",
    handle: handler,
  };
}

function message(payload: string, headers: Record<string, unknown> = {}): ConsumeMessage {
  return {
    content: Buffer.from(payload),
    fields: {
      consumerTag: "tag",
      deliveryTag: 1,
      redelivered: false,
      exchange: "raiji.test",
      routingKey: "test.created",
    },
    properties: {
      contentType: "application/json",
      headers,
    },
  } as unknown as ConsumeMessage;
}

function fakeChannel() {
  const channel = {
    ack: vi.fn(),
    nack: vi.fn(),
    publish: vi.fn((...args: unknown[]) => {
      const callback = args[4] as ((err: Error | null) => void) | undefined;
      callback?.(null);
      return true;
    }),
    assertExchange: vi.fn(async () => {}),
    assertQueue: vi.fn(async () => {}),
    bindQueue: vi.fn(async () => {}),
    consume: vi.fn(async () => {}),
    prefetch: vi.fn(async () => {}),
  };
  return channel as unknown as ConfirmChannel & typeof channel;
}

describe("rabbitmq — tratamento do consumidor", () => {
  it("confirma a mensagem quando o handler aceita o evento", async () => {
    const channel = fakeChannel();
    const outcome = await handleMessage(
      channel,
      consumer(async () => undefined),
      message('{"type":"user.created","userId":"u1"}'),
      log,
    );

    expect(outcome).toBe("acked");
    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it("envia JSON inválido direto para a DLQ (nack sem requeue)", async () => {
    const channel = fakeChannel();
    const msg = message("{invalido");

    const outcome = await handleMessage(channel, consumer(async () => undefined), msg, log);

    expect(outcome).toBe("dead-lettered");
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.publish).not.toHaveBeenCalled();
  });

  it("envia erro de schema (Zod) direto para a DLQ", async () => {
    const channel = fakeChannel();
    const msg = message('{"type":"user.created"}');

    const outcome = await handleMessage(
      channel,
      consumer(async () => {
        throw new z.ZodError([]);
      }),
      msg,
      log,
    );

    expect(outcome).toBe("dead-lettered");
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
  });

  it("reagenda falha transitória numa fila durável de retry, sem loop imediato", async () => {
    const channel = fakeChannel();
    const msg = message('{"type":"ride.created","rideId":"r1"}');

    const outcome = await handleMessage(
      channel,
      consumer(async () => {
        throw new Error("Mongo fora do ar");
      }),
      msg,
      log,
      { maxAttempts: 5, retryQueue: retryQueueName("chat.test") },
    );

    expect(outcome).toBe("retried");
    expect(channel.publish).toHaveBeenCalledTimes(1);
    const [exchange, routingKey, content, options] = channel.publish.mock.calls[0] as [
      string,
      string,
      Buffer,
      { headers: Record<string, unknown> },
    ];
    expect(exchange).toBe("");
    expect(routingKey).toBe("chat.test.retry");
    expect(content.toString()).toBe(msg.content.toString());
    expect(options.headers[RETRY_HEADER]).toBe(1);
    expect(channel.ack).toHaveBeenCalledWith(msg);
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it("incrementa o header de tentativas e manda à DLQ ao esgotar o limite", async () => {
    const channel = fakeChannel();
    const msg = message('{"type":"ride.created","rideId":"r1"}', { [RETRY_HEADER]: 5 });

    const outcome = await handleMessage(
      channel,
      consumer(async () => {
        throw new Error("falha permanente");
      }),
      msg,
      log,
      { maxAttempts: 5, retryQueue: retryQueueName("chat.test") },
    );

    expect(outcome).toBe("dead-lettered");
    expect(channel.publish).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it("não deixa a mensagem em loop se o canal não conseguir agendar o retry", async () => {
    const channel = fakeChannel();
    channel.publish.mockImplementationOnce(() => {
      throw new Error("canal fechado");
    });
    const msg = message('{"type":"ride.created","rideId":"r1"}');

    const outcome = await handleMessage(
      channel,
      consumer(async () => {
        throw new Error("falha transitória");
      }),
      msg,
      log,
      { maxAttempts: 5, retryQueue: retryQueueName("chat.test") },
    );

    expect(outcome).toBe("dead-lettered");
    expect(channel.nack).toHaveBeenCalledWith(msg, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
  });
});

describe("rabbitmq — topologia", () => {
  it("declara fila principal, DLQ e fila de retry com TTL", async () => {
    const channel = fakeChannel();

    await consume(
      channel,
      consumer(async () => undefined),
      log,
      { maxAttempts: 3, retryDelayMs: 250 },
    );

    expect(channel.assertQueue).toHaveBeenCalledWith("chat.test.dlq", { durable: true });
    expect(channel.assertQueue).toHaveBeenCalledWith(
      "chat.test.retry",
      expect.objectContaining({
        durable: true,
        arguments: expect.objectContaining({ "x-message-ttl": 250 }),
      }),
    );
    expect(channel.assertQueue).toHaveBeenCalledWith(
      "chat.test",
      expect.objectContaining({ durable: true, deadLetterExchange: "raiji.test.dlx" }),
    );
    expect(channel.bindQueue).toHaveBeenCalledWith("chat.test", "chat.test.retry-exchange", "");
    expect(channel.consume).toHaveBeenCalledTimes(1);
  });
});

describe("rabbitmq — publicação confirmada", () => {
  it("devolve true quando o broker confirma", async () => {
    const channel = fakeChannel();
    const publish = createPublishEvent(() => channel, log);

    await expect(publish("raiji.chat", "message.created", { id: "m1" })).resolves.toBe(true);
    expect(channel.publish).toHaveBeenCalledTimes(1);
  });

  it("devolve false e loga quando o broker rejeita", async () => {
    const channel = fakeChannel();
    channel.publish.mockImplementationOnce((...args: unknown[]) => {
      const callback = args[4] as (err: Error | null) => void;
      callback(new Error("nack"));
      return false;
    });
    const publish = createPublishEvent(() => channel, log);

    await expect(publish("raiji.chat", "message.created", { id: "m1" })).resolves.toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });

  it("devolve false quando o broker não está disponível", async () => {
    const publish = createPublishEvent(() => null, log);

    await expect(publish("raiji.chat", "message.created", { id: "m1" })).resolves.toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });
});
