import { Buffer } from "node:buffer";
import {
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
  connect,
  type Options,
  type SocketOptions,
} from "amqplib";
import type { SagaMessage } from "@netscript/plugin-sagas-core/domain";
import type {
  SagaTransportAck,
  SagaTransportHandler,
  SagaTransportMessage,
  SagaTransportPort,
  SagaTransportSubscription,
} from "@netscript/plugin-sagas-core/ports";

export type RabbitMqQueueType = "classic" | "quorum";
export type RabbitMqConfirmMode = "per-message" | "batched" | "none";

export type RabbitMqTransportLogger = Readonly<{
  debug(message: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(message: string, meta?: Readonly<Record<string, unknown>>): void;
  error(message: string, meta?: Readonly<Record<string, unknown>>): void;
}>;

export type RabbitMqSocketOptions = SocketOptions;

export type RabbitMqSagaTransportOptions = Readonly<{
  id?: string;
  url: string;
  socketOptions?: RabbitMqSocketOptions;
  exchangePrefix?: string;
  queuePrefix?: string;
  queueType?: RabbitMqQueueType;
  /** Delay queue storage type; defaults to queueType. */
  delayQueueType?: RabbitMqQueueType;
  confirmMode?: RabbitMqConfirmMode;
  /** Max window (ms) before flushing group-commit confirms when confirmMode === 'batched'. Default: 1. */
  batchConfirmWindowMs?: number;
  /** Max unconfirmed messages before forcing an immediate group-commit flush when confirmMode === 'batched'. Default: 16. */
  batchConfirmSize?: number;
  /** Consumer prefetch window (QoS). Default: 16. */
  prefetch?: number;
  /** Only intended for R-D reliability-cost benchmarking; disables broker consumer acks. Default: false. */
  noAck?: boolean;
  /** Maximum delivery attempts before routing to DLQ. Default: 5. */
  maxDeliveries?: number;
  logger?: RabbitMqTransportLogger;
  now?: () => Date;
}>;

type StoredAmqpEnvelope = Readonly<{
  schemaVersion: 1;
  topic: string;
  message: SagaMessage;
  timestamp: string;
}>;

type ActiveSubscription = {
  readonly topic: string;
  readonly queueName: string;
  readonly dlqName: string;
  readonly handler: SagaTransportHandler;
  consumerTag?: string;
};

type BatchWaiter = {
  resolve: () => void;
  reject: (err: unknown) => void;
};

const DELAY_BUCKETS_MS = [
  50,
  100,
  200,
  400,
  800,
  1600,
  3200,
  6400,
  12800,
  25600,
  60000,
] as const;

export class RabbitMqTransportAck implements SagaTransportAck {
  #settled = false;

  constructor(
    private readonly onAck: () => Promise<void> | void,
    private readonly onNack: (reason?: string) => Promise<void> | void,
  ) {}

  get settled(): boolean {
    return this.#settled;
  }

  async ack(): Promise<void> {
    if (this.#settled) return;
    this.#settled = true;
    await this.onAck();
  }

  async nack(reason?: string): Promise<void> {
    if (this.#settled) return;
    this.#settled = true;
    await this.onNack(reason);
  }
}

export class RabbitMqTransportSubscription implements SagaTransportSubscription {
  constructor(
    readonly topic: string,
    private readonly onUnsubscribe: (topic: string) => Promise<void>,
  ) {}

  unsubscribe(): Promise<void> {
    return this.onUnsubscribe(this.topic);
  }
}

export class RabbitMqSagaTransport implements SagaTransportPort {
  readonly id: string;
  readonly #options: Required<
    Pick<
      RabbitMqSagaTransportOptions,
      | "url"
      | "exchangePrefix"
      | "queuePrefix"
      | "queueType"
      | "delayQueueType"
      | "confirmMode"
      | "batchConfirmWindowMs"
      | "batchConfirmSize"
      | "prefetch"
      | "noAck"
      | "maxDeliveries"
    >
  > & RabbitMqSagaTransportOptions;

  #connection?: ChannelModel;
  #pubChannel?: Channel | ConfirmChannel;
  #subChannel?: Channel;
  #started = false;
  #stopping = false;
  #closingChannels = false;

  readonly #subscriptions = new Map<string, ActiveSubscription>();
  readonly #assertedTopics = new Set<string>();
  readonly #assertedDelayQueues = new Set<string>();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #now: () => Date;

  #batchWaiters: BatchWaiter[] = [];
  #batchTimer?: ReturnType<typeof setTimeout>;
  #flushingBatch = false;

  ackedCount = 0;
  redeliveredCount = 0;
  deadLetteredCount = 0;

  constructor(options: RabbitMqSagaTransportOptions) {
    if (!options.url) {
      throw new TypeError("RabbitMqSagaTransport requires a RabbitMQ AMQP URL.");
    }
    const queueType = options.queueType ?? "classic";
    this.#options = {
      ...options,
      exchangePrefix: options.exchangePrefix ?? "netscript.sagas",
      queuePrefix: options.queuePrefix ?? "netscript.sagas",
      queueType,
      delayQueueType: options.delayQueueType ?? queueType,
      confirmMode: options.confirmMode ?? "per-message",
      batchConfirmWindowMs: options.batchConfirmWindowMs ?? 1,
      batchConfirmSize: options.batchConfirmSize ?? 16,
      prefetch: options.prefetch ?? 16,
      noAck: options.noAck ?? false,
      maxDeliveries: options.maxDeliveries ?? 5,
    };
    this.id = options.id ?? `rabbitmq-${queueType}-transport`;
    this.#now = options.now ?? (() => new Date());
  }

  get mainExchange(): string {
    return `${this.#options.exchangePrefix}.events`;
  }

  get dlxExchange(): string {
    return `${this.#options.exchangePrefix}.dlx`;
  }

  queueNameFor(topic: string): string {
    return `${this.#options.queuePrefix}.q.${topic}`;
  }

  dlqNameFor(topic: string): string {
    return `${this.#options.queuePrefix}.dlq.${topic}`;
  }

  delayQueueNameFor(topic: string, bucketMs: number): string {
    return `${this.#options.queuePrefix}.delay.${topic}.${bucketMs}ms`;
  }

  isRunning(): boolean {
    return this.#started && !this.#stopping;
  }

  async start(): Promise<void> {
    if (this.#started) return;

    const conn = await connect(this.#options.url, {
      noDelay: true,
      ...this.#options.socketOptions,
    });
    conn.on("error", (err) => {
      if (!this.#stopping) {
        this.#options.logger?.error("RabbitMQ connection error", {
          error: err.message,
        });
      }
    });
    conn.on("close", () => {
      if (!this.#stopping) {
        this.#options.logger?.warn("RabbitMQ connection closed unexpectedly");
      }
    });

    const pubChannel = this.#options.confirmMode === "none"
      ? await conn.createChannel()
      : await conn.createConfirmChannel();
    pubChannel.on("error", (err) => {
      if (!this.#stopping) {
        this.#options.logger?.error("RabbitMQ publisher channel error", {
          error: err.message,
        });
      }
    });

    const subChannel = await conn.createChannel();
    subChannel.on("error", (err) => {
      if (!this.#stopping) {
        this.#options.logger?.error("RabbitMQ subscriber channel error", {
          error: err.message,
        });
      }
    });
    await subChannel.prefetch(this.#options.prefetch);

    await pubChannel.assertExchange(this.mainExchange, "direct", {
      durable: true,
    });
    await pubChannel.assertExchange(this.dlxExchange, "direct", {
      durable: true,
    });

    this.#connection = conn;
    this.#pubChannel = pubChannel;
    this.#subChannel = subChannel;
    this.#closingChannels = false;
    this.#started = true;

    for (const sub of this.#subscriptions.values()) {
      await this.#startSubscription(sub);
    }
  }

  async stop(_reason?: string): Promise<void> {
    if (!this.#started || this.#stopping) return;
    this.#stopping = true;

    const subChannel = this.#subChannel;
    if (subChannel) {
      for (const sub of this.#subscriptions.values()) {
        if (sub.consumerTag) {
          await subChannel.cancel(sub.consumerTag).catch(() => {});
          sub.consumerTag = undefined;
        }
      }
    }

    if (this.#inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.#inFlight]),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }

    if (this.#batchTimer) {
      clearTimeout(this.#batchTimer);
      this.#batchTimer = undefined;
    }
    await this.#flushBatch().catch(() => {});

    this.#closingChannels = true;
    await this.#subChannel?.close().catch(() => {});
    await this.#pubChannel?.close().catch(() => {});
    await this.#connection?.close().catch(() => {});

    this.#subChannel = undefined;
    this.#pubChannel = undefined;
    this.#connection = undefined;
    this.#assertedTopics.clear();
    this.#assertedDelayQueues.clear();
    this.#started = false;
    this.#stopping = false;
    this.#closingChannels = false;
  }

  async ensureTopic(topic: string): Promise<void> {
    if (this.#assertedTopics.has(topic)) return;
    const ch = this.#requirePubChannel();
    const qName = this.queueNameFor(topic);
    const dlqName = this.dlqNameFor(topic);

    const dlqArgs: Record<string, unknown> = {
      "x-queue-type": this.#options.queueType,
    };
    await ch.assertQueue(dlqName, { durable: true, arguments: dlqArgs });
    await ch.bindQueue(dlqName, this.dlxExchange, topic);

    const qArgs: Record<string, unknown> = {
      "x-queue-type": this.#options.queueType,
      "x-dead-letter-exchange": this.dlxExchange,
      "x-dead-letter-routing-key": topic,
    };
    if (this.#options.queueType === "quorum") {
      qArgs["x-delivery-limit"] = this.#options.maxDeliveries;
    }
    await ch.assertQueue(qName, { durable: true, arguments: qArgs });
    await ch.bindQueue(qName, this.mainExchange, topic);

    this.#assertedTopics.add(topic);
  }

  async ensureDelayQueue(topic: string, bucketMs: number): Promise<string> {
    await this.ensureTopic(topic);
    const delayQueue = this.delayQueueNameFor(topic, bucketMs);
    if (this.#assertedDelayQueues.has(delayQueue)) return delayQueue;

    const ch = this.#requirePubChannel();
    await ch.assertQueue(delayQueue, {
      durable: true,
      arguments: {
        "x-queue-type": this.#options.delayQueueType,
        "x-message-ttl": bucketMs,
        "x-dead-letter-exchange": this.mainExchange,
        "x-dead-letter-routing-key": topic,
      },
    });
    this.#assertedDelayQueues.add(delayQueue);
    return delayQueue;
  }

  async publish(topic: string, message: SagaMessage): Promise<void> {
    await this.ensureTopic(topic);
    const envelope: StoredAmqpEnvelope = {
      schemaVersion: 1,
      topic,
      message,
      timestamp: this.#now().toISOString(),
    };
    const payload = Buffer.from(JSON.stringify(envelope));
    await this.#publishRaw(
      this.mainExchange,
      topic,
      payload,
      {
        persistent: this.#options.confirmMode !== "none",
        contentType: "application/json",
        messageId: message.id ?? crypto.randomUUID(),
        ...(message.idempotencyKey
          ? { headers: { "x-idempotency-key": message.idempotencyKey } }
          : {}),
      },
    );
  }

  async publishDelayed(
    topic: string,
    message: SagaMessage,
    delayMs: number,
  ): Promise<void> {
    if (delayMs <= 0) {
      await this.publish(topic, message);
      return;
    }
    const deliverAt = this.#now().getTime() + delayMs;
    await this.#publishDelayedWithDeliverAt(
      topic,
      {
        schemaVersion: 1,
        topic,
        message,
        timestamp: this.#now().toISOString(),
      },
      delayMs,
      deliverAt,
      0,
    );
  }

  async subscribe(
    topic: string,
    handler: SagaTransportHandler,
  ): Promise<SagaTransportSubscription> {
    const sub: ActiveSubscription = {
      topic,
      queueName: this.queueNameFor(topic),
      dlqName: this.dlqNameFor(topic),
      handler,
    };
    this.#subscriptions.set(topic, sub);
    if (this.#started) {
      await this.#startSubscription(sub);
    }
    return new RabbitMqTransportSubscription(topic, (t) => this.#unsubscribe(t));
  }

  async getQueueLength(topic: string): Promise<number> {
    await this.ensureTopic(topic);
    const res = await this.#requirePubChannel().checkQueue(
      this.queueNameFor(topic),
    );
    return res.messageCount;
  }

  async getDeadLetterLength(topic: string): Promise<number> {
    await this.ensureTopic(topic);
    const res = await this.#requirePubChannel().checkQueue(
      this.dlqNameFor(topic),
    );
    return res.messageCount;
  }

  async #startSubscription(sub: ActiveSubscription): Promise<void> {
    await this.ensureTopic(sub.topic);
    const subChannel = this.#requireSubChannel();
    const { consumerTag } = await subChannel.consume(
      sub.queueName,
      (msg) => {
        if (!msg) return;
        const task = this.#handleDelivery(sub, subChannel, msg).finally(() => {
          this.#inFlight.delete(task);
        });
        this.#inFlight.add(task);
      },
      { noAck: this.#options.noAck },
    );
    sub.consumerTag = consumerTag;
  }

  async #handleDelivery(
    sub: ActiveSubscription,
    subChannel: Channel,
    msg: ConsumeMessage,
  ): Promise<void> {
    if (this.#stopping) {
      if (!this.#options.noAck && !this.#closingChannels) {
        try {
          subChannel.nack(msg, false, true);
        } catch {
          // ignore closing channel
        }
      }
      return;
    }

    const headers = msg.properties.headers ?? {};
    const deliverAtRaw = headers["x-deliver-at"];
    if (typeof deliverAtRaw === "number") {
      const remaining = deliverAtRaw - this.#now().getTime();
      if (remaining > 25) {
        const parsed = JSON.parse(msg.content.toString("utf8")) as StoredAmqpEnvelope;
        const hops = typeof headers["x-delay-hops"] === "number"
          ? headers["x-delay-hops"]
          : 0;
        await this.#publishDelayedWithDeliverAt(
          sub.topic,
          parsed,
          remaining,
          deliverAtRaw,
          hops + 1,
        );
        if (!this.#options.noAck && !this.#closingChannels) {
          subChannel.ack(msg);
        }
        return;
      }
    }

    let envelope: StoredAmqpEnvelope;
    try {
      envelope = JSON.parse(msg.content.toString("utf8")) as StoredAmqpEnvelope;
    } catch {
      if (!this.#options.noAck && !this.#closingChannels) {
        subChannel.nack(msg, false, false);
      }
      return;
    }

    const deliveryCountHeader = headers["x-delivery-count"] ??
      headers["x-acquired-count"] ??
      headers["x-retry-count"];
    const deliveryAttempt = typeof deliveryCountHeader === "number"
      ? deliveryCountHeader + 1
      : msg.fields.redelivered
      ? 2
      : 1;

    const transportMessage: SagaTransportMessage = Object.freeze({
      topic: sub.topic,
      message: {
        ...envelope.message,
        ...(envelope.message.occurredAt
          ? { occurredAt: new Date(envelope.message.occurredAt as unknown as string) }
          : {}),
      },
      receivedAt: new Date(envelope.timestamp),
      deliveryAttempt,
    });

    const ack = new RabbitMqTransportAck(
      () => {
        if (!this.#options.noAck && !this.#closingChannels) {
          subChannel.ack(msg);
          this.ackedCount++;
        } else if (this.#options.noAck) {
          this.ackedCount++;
        }
      },
      () => {
        if (!this.#options.noAck && !this.#closingChannels) {
          subChannel.nack(msg, false, false);
          this.deadLetteredCount++;
        }
      },
    );
    if (deliveryAttempt > 1) {
      this.redeliveredCount++;
    }

    try {
      await sub.handler(transportMessage, ack);
      if (!ack.settled) {
        await ack.ack();
      }
    } catch (error) {
      this.#options.logger?.error("RabbitMQ saga transport handler error", {
        topic: sub.topic,
        deliveryAttempt,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!this.#options.noAck && !ack.settled && !this.#closingChannels) {
        if (deliveryAttempt >= this.#options.maxDeliveries) {
          subChannel.nack(msg, false, false);
        } else if (this.#options.queueType === "quorum") {
          subChannel.nack(msg, false, true);
        } else {
          try {
            await this.#publishRaw(
              this.mainExchange,
              sub.topic,
              msg.content,
              {
                persistent: this.#options.confirmMode !== "none",
                contentType: "application/json",
                messageId: msg.properties.messageId,
                headers: {
                  ...headers,
                  "x-retry-count": deliveryAttempt,
                },
              },
            );
            subChannel.ack(msg);
          } catch {
            subChannel.nack(msg, false, true);
          }
        }
      }
    }
  }

  async #publishDelayedWithDeliverAt(
    topic: string,
    envelope: StoredAmqpEnvelope,
    remainingMs: number,
    deliverAt: number,
    hops: number,
  ): Promise<void> {
    const bucket = pickDelayBucket(remainingMs);
    const delayQueue = await this.ensureDelayQueue(topic, bucket);
    const payload = Buffer.from(JSON.stringify(envelope));
    await this.#publishRaw(
      "",
      delayQueue,
      payload,
      {
        persistent: this.#options.confirmMode !== "none",
        contentType: "application/json",
        messageId: envelope.message.id ?? crypto.randomUUID(),
        headers: {
          "x-deliver-at": deliverAt,
          "x-delay-hops": hops,
        },
      },
    );
  }

  async #publishRaw(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish,
  ): Promise<void> {
    const ch = this.#requirePubChannel();
    if (this.#options.confirmMode === "per-message") {
      const confirmCh = ch as ConfirmChannel;
      await new Promise<void>((resolve, reject) => {
        confirmCh.publish(
          exchange,
          routingKey,
          content,
          options,
          (err) => (err ? reject(err) : resolve()),
        );
      });
      return;
    }

    if (this.#options.confirmMode === "batched") {
      const confirmCh = ch as ConfirmChannel;
      const ok = confirmCh.publish(exchange, routingKey, content, options);
      const waitPromise = new Promise<void>((resolve, reject) => {
        this.#batchWaiters.push({ resolve, reject });
      });
      if (!ok || this.#batchWaiters.length >= this.#options.batchConfirmSize) {
        void this.#flushBatch();
      } else if (this.#options.batchConfirmWindowMs <= 0) {
        if (!this.#flushingBatch && this.#batchWaiters.length === 1) {
          queueMicrotask(() => {
            void this.#flushBatch();
          });
        }
      } else if (!this.#batchTimer) {
        this.#batchTimer = setTimeout(() => {
          this.#batchTimer = undefined;
          void this.#flushBatch();
        }, this.#options.batchConfirmWindowMs);
      }
      await waitPromise;
      return;
    }

    // confirmMode === 'none'
    const ok = ch.publish(exchange, routingKey, content, options);
    if (!ok) {
      await new Promise<void>((resolve) => ch.once("drain", resolve));
    }
  }

  async #flushBatch(): Promise<void> {
    if (this.#flushingBatch || this.#batchWaiters.length === 0) return;
    if (this.#batchTimer) {
      clearTimeout(this.#batchTimer);
      this.#batchTimer = undefined;
    }
    this.#flushingBatch = true;
    try {
      while (this.#batchWaiters.length > 0) {
        const batch = this.#batchWaiters;
        this.#batchWaiters = [];
        try {
          const confirmCh = this.#pubChannel as ConfirmChannel | undefined;
          if (confirmCh) {
            await confirmCh.waitForConfirms();
          }
          for (const w of batch) w.resolve();
        } catch (err) {
          for (const w of batch) w.reject(err);
        }
      }
    } finally {
      this.#flushingBatch = false;
    }
  }

  async #unsubscribe(topic: string): Promise<void> {
    const sub = this.#subscriptions.get(topic);
    if (!sub) return;
    if (sub.consumerTag && this.#subChannel) {
      await this.#subChannel.cancel(sub.consumerTag).catch(() => {});
      sub.consumerTag = undefined;
    }
    this.#subscriptions.delete(topic);
  }

  #requirePubChannel(): Channel | ConfirmChannel {
    if (!this.#pubChannel) {
      throw new TypeError("RabbitMqSagaTransport is not started.");
    }
    return this.#pubChannel;
  }

  #requireSubChannel(): Channel {
    if (!this.#subChannel) {
      throw new TypeError("RabbitMqSagaTransport subscriber is not started.");
    }
    return this.#subChannel;
  }
}

export function createRabbitMqSagaTransport(
  options: RabbitMqSagaTransportOptions,
): RabbitMqSagaTransport {
  return new RabbitMqSagaTransport(options);
}

function pickDelayBucket(delayMs: number): number {
  let chosen: number = DELAY_BUCKETS_MS[0];
  for (const bucket of DELAY_BUCKETS_MS) {
    if (bucket <= delayMs) {
      chosen = bucket;
    } else {
      break;
    }
  }
  return chosen;
}
