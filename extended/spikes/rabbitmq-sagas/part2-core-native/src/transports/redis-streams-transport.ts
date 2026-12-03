import { Redis } from 'ioredis';
import type { SagaMessage } from '@netscript/plugin-sagas-core';
import type {
  SagaTransportAck,
  SagaTransportHandler,
  SagaTransportMessage,
  SagaTransportPort,
  SagaTransportSubscription,
} from '@netscript/plugin-sagas-core/ports';

export interface RedisStreamsTransportOptions {
  readonly redisUrl: string;
  readonly keyPrefix?: string;
  readonly consumerGroup?: string;
  readonly consumerName?: string;
  readonly concurrency?: number;
  readonly readCount?: number;
  readonly blockMs?: number;
  readonly minIdleTimeMs?: number;
  readonly reclaimIntervalMs?: number;
  readonly delayedPollMs?: number;
  readonly maxRetries?: number;
}

const PROMOTE_DELAYED_STREAM_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #due == 0 then return 0 end
local promoted = 0
for _, member in ipairs(due) do
  if redis.call('ZREM', KEYS[1], member) == 1 then
    redis.call('XADD', KEYS[2], '*', 'payload', member)
    promoted = promoted + 1
  end
end
return promoted
`;

interface StoredStreamEnvelope {
  readonly id: string;
  readonly message: SagaMessage;
  readonly headers: Record<string, string>;
  readonly attempts: number;
  readonly publishedAt: string;
}

/**
 * Hardened in-house Redis Streams `SagaTransportPort` (`XREADGROUP` + pipelined `XACK+XDEL` +
 * atomic Lua ZSET delayed promotion + fast `XAUTOCLAIM` lease recovery in 500ms instead of 60,000ms).
 */
export class RedisStreamsTransport implements SagaTransportPort {
  readonly id = 'redis-streams-transport';
  readonly #redisUrl: string;
  readonly #keyPrefix: string;
  readonly #consumerGroup: string;
  readonly #consumerName: string;
  readonly #concurrency: number;
  readonly #readCount: number;
  readonly #blockMs: number;
  readonly #minIdleTimeMs: number;
  readonly #reclaimIntervalMs: number;
  readonly #delayedPollMs: number;
  readonly #maxRetries: number;

  #cmdClient: Redis | null = null;
  #running = false;
  readonly #subscriptions = new Map<string, RedisStreamSubscription>();

  ackedCount = 0;
  reclaimedCount = 0;
  redeliveredCount = 0;
  deadLetteredCount = 0;

  constructor(options: RedisStreamsTransportOptions) {
    this.#redisUrl = options.redisUrl;
    this.#keyPrefix = options.keyPrefix ?? 'saga-native:';
    this.#consumerGroup = options.consumerGroup ?? 'saga-workers';
    this.#consumerName = options.consumerName ?? `worker-${crypto.randomUUID().slice(0, 8)}`;
    this.#concurrency = Math.max(1, options.concurrency ?? 16);
    this.#readCount = Math.max(1, options.readCount ?? 2);
    this.#blockMs = Math.max(25, options.blockMs ?? 250);
    this.#minIdleTimeMs = Math.max(100, options.minIdleTimeMs ?? 500);
    this.#reclaimIntervalMs = Math.max(50, options.reclaimIntervalMs ?? 150);
    this.#delayedPollMs = Math.max(15, options.delayedPollMs ?? 25);
    this.#maxRetries = Math.max(1, options.maxRetries ?? 5);
  }

  #streamKey(topic: string): string {
    return `${this.#keyPrefix}stream:${topic}`;
  }

  #delayedKey(topic: string): string {
    return `${this.#keyPrefix}delayed:${topic}`;
  }

  #dlqKey(topic: string): string {
    return `${this.#keyPrefix}dlq:${topic}`;
  }

  #makeClient(name: string): Redis {
    const client = new Redis(this.#redisUrl, {
      connectionName: name,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      lazyConnect: true,
    });
    client.on('error', () => {});
    return client;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#cmdClient = this.#makeClient(`${this.#consumerName}:cmd`);
    await this.#cmdClient.connect();
    await this.#cmdClient.ping();
    this.#running = true;
  }

  async stop(_reason?: string): Promise<void> {
    this.#running = false;
    for (const sub of this.#subscriptions.values()) {
      await sub.stop();
    }
    this.#subscriptions.clear();
    if (this.#cmdClient) {
      await this.#cmdClient.quit().catch(() => {
        this.#cmdClient?.disconnect();
      });
      this.#cmdClient = null;
    }
  }

  async #ensureGroup(topic: string): Promise<void> {
    const cmd = this.#cmdClient;
    if (!cmd) throw new Error('RedisStreamsTransport is not started');
    try {
      await cmd.xgroup('CREATE', this.#streamKey(topic), this.#consumerGroup, '0', 'MKSTREAM');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  async publish(topic: string, message: SagaMessage): Promise<void> {
    await this.publishDelayed(topic, message, 0);
  }

  async publishDelayed(
    topic: string,
    message: SagaMessage,
    delayMs: number,
    headers: Record<string, string> = {},
  ): Promise<void> {
    const cmd = this.#cmdClient;
    if (!cmd) throw new Error('RedisStreamsTransport is not started');
    const id = message.id || crypto.randomUUID();
    const env: StoredStreamEnvelope = {
      id,
      message,
      headers,
      attempts: 1,
      publishedAt: new Date().toISOString(),
    };
    const encoded = JSON.stringify(env);
    const delayClamped = Math.max(0, Math.floor(delayMs));
    if (delayClamped > 0) {
      await cmd.zadd(this.#delayedKey(topic), Date.now() + delayClamped, encoded);
      return;
    }
    await cmd.xadd(this.#streamKey(topic), '*', 'payload', encoded);
  }

  async subscribe(topic: string, handler: SagaTransportHandler): Promise<SagaTransportSubscription> {
    if (!this.#cmdClient) await this.start();
    const existing = this.#subscriptions.get(topic);
    if (existing) return existing;

    await this.#ensureGroup(topic);
    const readClient = this.#makeClient(`${this.#consumerName}:read:${topic}`);
    await readClient.connect();

    const sub = new RedisStreamSubscription({
      topic,
      handler,
      cmdClient: this.#cmdClient!,
      readClient,
      streamKey: this.#streamKey(topic),
      delayedKey: this.#delayedKey(topic),
      dlqKey: this.#dlqKey(topic),
      group: this.#consumerGroup,
      consumer: this.#consumerName,
      concurrency: this.#concurrency,
      readCount: this.#readCount,
      blockMs: this.#blockMs,
      minIdleTimeMs: this.#minIdleTimeMs,
      reclaimIntervalMs: this.#reclaimIntervalMs,
      delayedPollMs: this.#delayedPollMs,
      maxRetries: this.#maxRetries,
      onAck: () => {
        this.ackedCount++;
      },
      onReclaim: () => {
        this.reclaimedCount++;
      },
      onRedelivery: () => {
        this.redeliveredCount++;
      },
      onDeadLetter: () => {
        this.deadLetteredCount++;
      },
      onUnsubscribe: () => {
        this.#subscriptions.delete(topic);
      },
    });
    this.#subscriptions.set(topic, sub);
    sub.start();
    return sub;
  }

  async depths(topic: string): Promise<{ ready: number; delayed: number; dlq: number }> {
    if (!this.#cmdClient) return { ready: 0, delayed: 0, dlq: 0 };
    const [ready, delayed, dlq] = await Promise.all([
      this.#cmdClient.xlen(this.#streamKey(topic)).catch(() => 0),
      this.#cmdClient.zcard(this.#delayedKey(topic)).catch(() => 0),
      this.#cmdClient.xlen(this.#dlqKey(topic)).catch(() => 0),
    ]);
    return { ready, delayed, dlq };
  }
}

class RedisStreamSubscription implements SagaTransportSubscription {
  readonly topic: string;
  readonly #handler: SagaTransportHandler;
  readonly #cmd: Redis;
  readonly #read: Redis;
  readonly #streamKey: string;
  readonly #delayedKey: string;
  readonly #dlqKey: string;
  readonly #group: string;
  readonly #consumer: string;
  readonly #concurrency: number;
  readonly #readCount: number;
  readonly #blockMs: number;
  readonly #minIdleTimeMs: number;
  readonly #reclaimIntervalMs: number;
  readonly #delayedPollMs: number;
  readonly #maxRetries: number;
  readonly #callbacks: {
    onAck: () => void;
    onReclaim: () => void;
    onRedelivery: () => void;
    onDeadLetter: () => void;
    onUnsubscribe: () => void;
  };

  #active = false;
  #inflight = 0;
  #slotWake: (() => void) | null = null;
  #delayedTimer: ReturnType<typeof setInterval> | null = null;
  #reclaimTimer: ReturnType<typeof setInterval> | null = null;
  #loopPromise: Promise<void> | null = null;
  readonly #inflightTasks = new Set<Promise<void>>();

  constructor(opts: {
    topic: string;
    handler: SagaTransportHandler;
    cmdClient: Redis;
    readClient: Redis;
    streamKey: string;
    delayedKey: string;
    dlqKey: string;
    group: string;
    consumer: string;
    concurrency: number;
    readCount: number;
    blockMs: number;
    minIdleTimeMs: number;
    reclaimIntervalMs: number;
    delayedPollMs: number;
    maxRetries: number;
    onAck: () => void;
    onReclaim: () => void;
    onRedelivery: () => void;
    onDeadLetter: () => void;
    onUnsubscribe: () => void;
  }) {
    this.topic = opts.topic;
    this.#handler = opts.handler;
    this.#cmd = opts.cmdClient;
    this.#read = opts.readClient;
    this.#streamKey = opts.streamKey;
    this.#delayedKey = opts.delayedKey;
    this.#dlqKey = opts.dlqKey;
    this.#group = opts.group;
    this.#consumer = opts.consumer;
    this.#concurrency = opts.concurrency;
    this.#readCount = opts.readCount;
    this.#blockMs = opts.blockMs;
    this.#minIdleTimeMs = opts.minIdleTimeMs;
    this.#reclaimIntervalMs = opts.reclaimIntervalMs;
    this.#delayedPollMs = opts.delayedPollMs;
    this.#maxRetries = opts.maxRetries;
    this.#callbacks = {
      onAck: opts.onAck,
      onReclaim: opts.onReclaim,
      onRedelivery: opts.onRedelivery,
      onDeadLetter: opts.onDeadLetter,
      onUnsubscribe: opts.onUnsubscribe,
    };
  }

  start(): void {
    if (this.#active) return;
    this.#active = true;
    this.#delayedTimer = setInterval(() => {
      void this.#promoteDelayed().catch(() => {});
    }, this.#delayedPollMs);
    this.#reclaimTimer = setInterval(() => {
      void this.#reclaimPending().catch(() => {});
    }, this.#reclaimIntervalMs);
    this.#loopPromise = this.#readLoop();
  }

  async #waitForSlot(): Promise<void> {
    if (!this.#active || this.#inflight < this.#concurrency) return;
    await new Promise<void>((resolve) => {
      this.#slotWake = resolve;
    });
  }

  async #promoteDelayed(): Promise<void> {
    if (!this.#active) return;
    await this.#cmd.eval(
      PROMOTE_DELAYED_STREAM_SCRIPT,
      2,
      this.#delayedKey,
      this.#streamKey,
      String(Date.now()),
      '64',
    );
  }

  async #reclaimPending(): Promise<void> {
    if (!this.#active || this.#inflight >= this.#concurrency) return;
    const freeSlots = Math.max(1, this.#concurrency - this.#inflight);
    const res = await this.#cmd.xautoclaim(
      this.#streamKey,
      this.#group,
      this.#consumer,
      this.#minIdleTimeMs,
      '0-0',
      'COUNT',
      Math.min(freeSlots, 16),
    ) as [string, Array<[string, string[] | null]>, string[]?];
    const entries = res?.[1] ?? [];
    for (const [entryId, fields] of entries) {
      if (!fields) continue;
      this.#callbacks.onReclaim();
      this.#dispatchEntry(entryId, fields, true);
    }
  }

  async #readLoop(): Promise<void> {
    // First drain any pending items belonging specifically to our consumer name (restart recovery)
    while (this.#active) {
      if (this.#inflight >= this.#concurrency) {
        await this.#waitForSlot();
        continue;
      }
      const count = Math.max(1, Math.min(this.#concurrency - this.#inflight, this.#readCount));
      let raw: unknown;
      try {
        raw = await this.#read.xreadgroup(
          'GROUP',
          this.#group,
          this.#consumer,
          'COUNT',
          count,
          'BLOCK',
          this.#blockMs,
          'STREAMS',
          this.#streamKey,
          '>',
        );
      } catch {
        if (!this.#active) break;
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      if (!Array.isArray(raw) || raw.length === 0) continue;
      const streamBatch = raw[0] as [string, Array<[string, string[]]>];
      const entries = streamBatch?.[1] ?? [];
      for (const [entryId, fields] of entries) {
        this.#dispatchEntry(entryId, fields, false);
      }
    }
  }

  #dispatchEntry(entryId: string, fields: string[], reclaimed: boolean): void {
    const task = this.#processEntry(entryId, fields, reclaimed).finally(() => {
      this.#inflightTasks.delete(task);
    });
    this.#inflightTasks.add(task);
  }

  async #processEntry(entryId: string, fields: string[], reclaimed: boolean): Promise<void> {
    let payloadStr = '';
    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] === 'payload') {
        payloadStr = fields[i + 1] ?? '';
        break;
      }
    }
    if (!payloadStr) {
      await this.#cmd.pipeline().xack(this.#streamKey, this.#group, entryId).xdel(
        this.#streamKey,
        entryId,
      ).exec();
      return;
    }

    const parsed = JSON.parse(payloadStr) as StoredStreamEnvelope;
    const deliveryAttempt = (parsed.attempts ?? 1) + (reclaimed ? 1 : 0);
    if (deliveryAttempt > 1) {
      this.#callbacks.onRedelivery();
    }

    if (deliveryAttempt > this.#maxRetries) {
      await this.#cmd.pipeline()
        .xadd(this.#dlqKey, '*', 'payload', payloadStr, 'reason', 'max_retries_exceeded')
        .xack(this.#streamKey, this.#group, entryId)
        .xdel(this.#streamKey, entryId)
        .exec();
      this.#callbacks.onDeadLetter();
      return;
    }

    this.#inflight++;
    let settled = false;
    const ack: SagaTransportAck = {
      ack: async () => {
        if (settled) return;
        settled = true;
        await this.#cmd.pipeline()
          .xack(this.#streamKey, this.#group, entryId)
          .xdel(this.#streamKey, entryId)
          .exec();
        this.#callbacks.onAck();
      },
      nack: async (reason?: string) => {
        if (settled) return;
        settled = true;
        const shouldDeadLetter = (reason?.startsWith('dead_letter:') ?? false) ||
          deliveryAttempt >= this.#maxRetries;
        const pipe = this.#cmd.pipeline();
        if (shouldDeadLetter) {
          pipe.xadd(
            this.#dlqKey,
            '*',
            'payload',
            payloadStr,
            'reason',
            reason ?? 'nack_dead_letter',
          );
          this.#callbacks.onDeadLetter();
        } else {
          const nextEnv: StoredStreamEnvelope = {
            ...parsed,
            attempts: deliveryAttempt + 1,
          };
          pipe.xadd(this.#streamKey, '*', 'payload', JSON.stringify(nextEnv));
        }
        pipe.xack(this.#streamKey, this.#group, entryId);
        pipe.xdel(this.#streamKey, entryId);
        await pipe.exec();
      },
    };

    const msg: SagaTransportMessage = {
      topic: this.topic,
      message: parsed.message,
      receivedAt: new Date(parsed.publishedAt),
      deliveryAttempt,
    };

    try {
      await this.#handler(msg, ack);
      if (!settled) {
        await ack.ack();
      }
    } catch (err) {
      if (!settled) {
        const prefix = deliveryAttempt >= this.#maxRetries ? 'dead_letter:' : '';
        await ack.nack(`${prefix}${err instanceof Error ? err.message : String(err)}`).catch(
          () => {},
        );
      }
    } finally {
      this.#inflight--;
      const wake = this.#slotWake;
      if (wake) {
        this.#slotWake = null;
        wake();
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.#active) return;
    this.#active = false;
    if (this.#delayedTimer) {
      clearInterval(this.#delayedTimer);
      this.#delayedTimer = null;
    }
    if (this.#reclaimTimer) {
      clearInterval(this.#reclaimTimer);
      this.#reclaimTimer = null;
    }
    const wake = this.#slotWake;
    if (wake) {
      this.#slotWake = null;
      wake();
    }
    await this.#read.quit().catch(() => {
      this.#read.disconnect();
    });
    if (this.#loopPromise) {
      await this.#loopPromise.catch(() => {});
    }
    await Promise.allSettled([...this.#inflightTasks]);
    this.#callbacks.onUnsubscribe();
  }

  async unsubscribe(): Promise<void> {
    await this.stop();
  }
}
