import amqp, {
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from "amqplib";
import type { FastifyBaseLogger } from "fastify";
import fp from "fastify-plugin";
import { z } from "zod";
import { handleRideEvent, RideNotFoundError } from "../modules/rides/ride-events";
import { handleUserEvent } from "../modules/users/user-events";

const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_RETRY_MAX_ATTEMPTS = 5;
/** Header durável com o número de reagendamentos já feitos para a mensagem. */
export const RETRY_HEADER = "x-retry-count";
/** Mensagens novas saem por aqui (o backend manda o push) */
export const CHAT_EXCHANGE = "raiji.chat";

export interface Consumer {
  /** Nome curto para os logs */
  name: string;
  exchange: string;
  queue: string;
  routingKey: string;
  handle: (payload: unknown, log: FastifyBaseLogger) => Promise<unknown>;
}

const CONSUMERS: Consumer[] = [
  {
    // Ciclo de vida do usuário (Keycloak -> raiji.users)
    name: "usuários",
    exchange: Bun.env.RABBITMQ_USERS_EXCHANGE || "raiji.users",
    queue: "chat.user-events",
    routingKey: "user.*",
    handle: handleUserEvent,
  },
  {
    // Grupos de carona (backend -> raiji.rides)
    name: "caronas",
    exchange: Bun.env.RABBITMQ_RIDES_EXCHANGE || "raiji.rides",
    queue: "chat.ride-events",
    routingKey: "ride.*",
    handle: (payload) => handleRideEvent(payload),
  },
];

declare module "fastify" {
  interface FastifyInstance {
    /**
     * Publica um evento (JSON) e aguarda a confirmação do broker.
     * Sem broker, só registra no log: o chat continua funcionando.
     */
    publishEvent: (exchange: string, routingKey: string, payload: unknown) => Promise<boolean>;
  }
}

function envInteger(name: string, fallback: number, min = 0): number {
  const parsed = Number(Bun.env[name]);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

/** Atraso do retry durável (TTL da fila de retry). */
export function retryDelayMs(): number {
  return envInteger("RETRY_DELAY_MS", DEFAULT_RETRY_DELAY_MS, 1);
}

/** Quantas vezes uma mensagem pode ser reagendada antes de ir para a DLQ. */
export function retryMaxAttempts(): number {
  return envInteger("RETRY_MAX_ATTEMPTS", DEFAULT_RETRY_MAX_ATTEMPTS);
}

export const dlxName = (exchange: string) => `${exchange}.dlx`;
export const dlqName = (queue: string) => `${queue}.dlq`;
export const retryQueueName = (queue: string) => `${queue}.retry`;
export const retryExchangeName = (queue: string) => `${queue}.retry-exchange`;

/** Lê o contador durável de tentativas do header (mensagens antigas não têm). */
export function retryCount(msg: ConsumeMessage): number {
  const raw = msg.properties.headers?.[RETRY_HEADER];
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Payload inválido não melhora com nova tentativa: vai direto à DLQ. */
export function isInvalidEvent(err: unknown): boolean {
  return err instanceof SyntaxError || err instanceof z.ZodError;
}

/**
 * Publica no canal de confirmação e espera o broker confirmar a mensagem.
 * O callback do ConfirmChannel cobre tanto falha de publicação quanto nack do broker.
 */
export function publishConfirmed(
  channel: Pick<ConfirmChannel, "publish">,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: Parameters<ConfirmChannel["publish"]>[3],
): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      channel.publish(exchange, routingKey, content, options, (err) => {
        if (err) reject(err);
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

/** Decoração testável: recebe uma função que devolve o canal atual (ou null). */
export function createPublishEvent(
  currentPublisher: () => ConfirmChannel | null,
  log: Pick<FastifyBaseLogger, "warn">,
) {
  return async (exchange: string, routingKey: string, payload: unknown): Promise<boolean> => {
    const publisher = currentPublisher();
    if (!publisher) {
      log.warn({ routingKey }, "rabbitmq indisponível: evento não publicado");
      return false;
    }
    try {
      await publishConfirmed(publisher, exchange, routingKey, Buffer.from(JSON.stringify(payload)), {
        contentType: "application/json",
        persistent: true,
      });
      return true;
    } catch (err) {
      log.warn({ err, routingKey }, "falha ao publicar evento");
      return false;
    }
  };
}

export interface RetryPolicy {
  /** Tentativas de retry já permitidas (0 = nenhuma). */
  maxAttempts: number;
  /** Fila durável com TTL que devolve a mensagem à fila principal. */
  retryQueue: string;
}

export type MessageOutcome = "acked" | "retried" | "dead-lettered";

/**
 * Trata uma mensagem já entregue pelo broker:
 * - sucesso -> ack;
 * - JSON/Zod inválido -> nack sem requeue (DLQ);
 * - falha transitória -> publica na fila de retry (TTL + DLX de volta) e confirma a original;
 * - tentativas esgotadas (header `x-retry-count`) -> nack sem requeue (DLQ).
 *
 * A contagem vive no header da mensagem, na fila durável de retry: sobrevive a
 * restart dos consumidores e não deixa a mensagem em loop infinito.
 */
export async function handleMessage(
  channel: Pick<ConfirmChannel, "ack" | "nack" | "publish">,
  consumer: Consumer,
  msg: ConsumeMessage,
  log: FastifyBaseLogger,
  policy: RetryPolicy = { maxAttempts: retryMaxAttempts(), retryQueue: retryQueueName(consumer.queue) },
): Promise<MessageOutcome> {
  try {
    await consumer.handle(JSON.parse(msg.content.toString()), log);
    channel.ack(msg);
    return "acked";
  } catch (err) {
    if (isInvalidEvent(err)) {
      log.warn({ err, routingKey: msg.fields.routingKey }, `evento de ${consumer.name} inválido: enviado à DLQ`);
      channel.nack(msg, false, false);
      return "dead-lettered";
    }

    // Falha temporária (Mongo fora do ar, evento fora de ordem): tenta de novo.
    if (!(err instanceof RideNotFoundError)) log.error({ err }, `falha ao processar evento de ${consumer.name}`);

    const attempts = retryCount(msg);
    if (attempts >= policy.maxAttempts) {
      log.error(
        { err, attempts, maxAttempts: policy.maxAttempts },
        `evento de ${consumer.name} esgotou as tentativas: enviado à DLQ`,
      );
      channel.nack(msg, false, false);
      return "dead-lettered";
    }

    try {
      await publishConfirmed(channel, "", policy.retryQueue, msg.content, {
        persistent: true,
        contentType: msg.properties.contentType,
        headers: { ...(msg.properties.headers ?? {}), [RETRY_HEADER]: attempts + 1 },
      });
      channel.ack(msg);
      log.warn(
        { routingKey: msg.fields.routingKey, attempt: attempts + 1, maxAttempts: policy.maxAttempts },
        `falha temporária em ${consumer.name}: reagendado`,
      );
      return "retried";
    } catch (publishErr) {
      // Sem conseguir agendar o retry, não confirma a mensagem: DLQ em vez de loop.
      log.error({ err: publishErr }, `falha ao reagendar evento de ${consumer.name}: enviado à DLQ`);
      channel.nack(msg, false, false);
      return "dead-lettered";
    }
  }
}

export interface ConsumeOptions {
  maxAttempts?: number;
  retryDelayMs?: number;
}

/**
 * Declara a topologia existente (exchange, DLX, DLQ, fila principal) e acrescenta
 * a fila durável de retry: TTL de `retryDelayMs` e dead-letter de volta para a
 * fila principal via fanout. O nome da fila principal e da DLQ não muda.
 */
export async function consume(
  channel: ConfirmChannel,
  consumer: Consumer,
  log: FastifyBaseLogger,
  options: ConsumeOptions = {},
): Promise<void> {
  const deadLetterExchange = dlxName(consumer.exchange);
  const queueDeadLetter = dlqName(consumer.queue);
  const retryQueue = retryQueueName(consumer.queue);
  const retryExchange = retryExchangeName(consumer.queue);
  const delay = options.retryDelayMs ?? retryDelayMs();
  const maxAttempts = options.maxAttempts ?? retryMaxAttempts();

  await channel.assertExchange(consumer.exchange, "topic", { durable: true });
  await channel.assertExchange(deadLetterExchange, "fanout", { durable: true });
  await channel.assertQueue(queueDeadLetter, { durable: true });
  await channel.bindQueue(queueDeadLetter, deadLetterExchange, "");

  await channel.assertExchange(retryExchange, "fanout", { durable: true });
  await channel.assertQueue(retryQueue, {
    durable: true,
    arguments: {
      "x-message-ttl": delay,
      "x-dead-letter-exchange": retryExchange,
    },
  });

  // Argumentos idênticos aos de antes: a fila existente continua válida.
  await channel.assertQueue(consumer.queue, { durable: true, deadLetterExchange });
  await channel.bindQueue(consumer.queue, consumer.exchange, consumer.routingKey);
  await channel.bindQueue(consumer.queue, retryExchange, "");

  await channel.consume(consumer.queue, async (msg: ConsumeMessage | null) => {
    if (!msg) return;
    try {
      await handleMessage(channel, consumer, msg, log, { maxAttempts, retryQueue });
    } catch (err) {
      // Erro inesperado no próprio tratamento: não deixa a mensagem em loop.
      log.error({ err }, `falha inesperada ao tratar evento de ${consumer.name}`);
      try {
        channel.nack(msg, false, false);
      } catch {
        // canal fechado: o broker reentrega a mensagem não confirmada sozinho
      }
    }
  });
  log.info({ queue: consumer.queue, exchange: consumer.exchange }, `rabbitmq: consumindo eventos de ${consumer.name}`);
}

/**
 * Mensageria do chat:
 * - consome eventos de usuário (Keycloak) e de carona (backend), cada um com sua DLQ;
 * - publica `message.created` em `raiji.chat` para o backend mandar o push.
 *
 * Reconexão automática do amqplib (`recovery`): o `setup` recria tudo a cada conexão.
 * Não bloqueia a subida do chat: sem broker, a API continua no ar (sem grupos e sem push).
 */
export default fp(async (app) => {
  let publisher: ConfirmChannel | null = null;
  app.decorate("publishEvent", createPublishEvent(() => publisher, app.log));

  const uri = Bun.env.RABBITMQ_URI;
  if (!uri) {
    app.log.warn("RABBITMQ_URI não definido: grupos de carona, usuários e push desativados");
    return;
  }

  async function setup(model: ChannelModel) {
    // Canal de confirmação também para o consumo: o retry durável espera o ack do broker.
    const channel = await model.createConfirmChannel();
    await channel.prefetch(10);
    for (const consumer of CONSUMERS) await consume(channel, consumer, app.log);

    const pub = await model.createConfirmChannel();
    await pub.assertExchange(CHAT_EXCHANGE, "topic", { durable: true });
    pub.on("close", () => {
      if (publisher === pub) publisher = null;
    });
    publisher = pub;
  }

  const connection = await amqp.connect(uri, {
    clientProperties: { connection_name: "raiji-chat" },
    recovery: { initialDelay: 500, maxDelay: 15_000, waitForConnect: false, setup },
  });
  connection.on("disconnect", (err) => {
    publisher = null;
    app.log.warn({ err }, "rabbitmq: desconectado, reconectando");
  });
  connection.on("reconnect-scheduled", ({ attempt, delay }) =>
    app.log.info({ attempt, delay }, "rabbitmq: nova tentativa de conexão agendada"),
  );
  connection.on("error", (err) => app.log.error({ err }, "rabbitmq: erro"));

  app.addHook("onClose", async () => {
    await connection.close().catch(() => {});
  });
});
