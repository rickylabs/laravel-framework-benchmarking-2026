import { Redis } from 'ioredis';
import type { SagaMessage } from '@netscript/plugin-sagas-core';
import type {
  SagaTransportAck,
  SagaTransportHandler,
  SagaTransportMessage,
  SagaTransportPort,
  SagaTransportSubscription,
} from '@netscript/plugin-sagas-core/ports';

export interface GarnetLuaTransportOptions {
  readonly garnetUrl: string;
  readonly keyPrefix?: string;
  readonly consumerId?: string;
  readonly concurrency?: number;
  readonly claimBatchSize?: number;
  readonly leaseMs?: number;
  readonly reclaimIntervalMs?: number;
  readonly delayedPollMs?: number;
  readonly maxRetries?: number;
}

/**
 * Shared-key atomic Lua scripts (zero per-UUID `processing:*` keys, eliminating NetScript bug N9).
 * Every accessed key is declared in KEYS[] to satisfy Garnet `--lua-transaction-mode`.
 */
const ENQUEUE_SCRIPT = `
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('HSET', KEYS[3], ARGV[1], ARGV[3])
redis.call('LPUSH', KEYS[1], ARGV[1])
return 1
`;

const ENQUEUE_DELAYED_SCRIPT = `
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('HSET', KEYS[3], ARGV[1], ARGV[3])
redis.call('ZADD', KEYS[1], tonumber(ARGV[4]), ARGV[1])
return 1
`;

const CLAIM_BATCH_SCRIPT = `
local batch = tonumber(ARGV[2]) or 1
local expireAt = tonumber(ARGV[1])
local out = {}
for i = 1, batch do
  local id = redis.call('RPOP', KEYS[1])
  if not id then break end
  local data = redis.call('HGET', KEYS[3], id)
  if data then
    redis.call('ZADD', KEYS[2], expireAt, id)
    local attempts = redis.call('HGET', KEYS[4], id) or '1'
    out[#out + 1] = id
    out[#out + 1] = data
    out[#out + 1] = attempts
  else
    redis.call('ZREM', KEYS[2], id)
    redis.call('HDEL', KEYS[4], id)
  end
end
return out
`;

const ACK_SCRIPT = `
if redis.call('HGET', KEYS[3], ARGV[1]) ~= ARGV[2] then
  return 0
end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
redis.call('HDEL', KEYS[3], ARGV[1])
return 1
`;

const NACK_SCRIPT = `
local maxRetries = tonumber(ARGV[2]) or 5
local requeue = ARGV[3] == '1'
if redis.call('HGET', KEYS[4], ARGV[1]) ~= ARGV[4] then
  return 0
end
if redis.call('ZREM', KEYS[2], ARGV[1]) == 0 then
  return 0
end
local nextAttempts = tonumber(redis.call('HINCRBY', KEYS[4], ARGV[1], 1))
if requeue and nextAttempts <= maxRetries then
  redis.call('LPUSH', KEYS[1], ARGV[1])
  return 1
end
local payload = redis.call('HGET', KEYS[3], ARGV[1])
redis.call('HDEL', KEYS[3], ARGV[1])
redis.call('HDEL', KEYS[4], ARGV[1])
if payload then
  redis.call('LPUSH', KEYS[5], payload)
end
return 2
`;

const RECLAIM_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #due == 0 then return 0 end
local maxRetries = tonumber(ARGV[3]) or 5
local reclaimed = 0
for _, id in ipairs(due) do
  if redis.call('ZREM', KEYS[2], id) == 1 then
    local nextAttempts = tonumber(redis.call('HINCRBY', KEYS[4], id, 1))
    if nextAttempts <= maxRetries then
      redis.call('LPUSH', KEYS[1], id)
      reclaimed = reclaimed + 1
    else
      local payload = redis.call('HGET', KEYS[3], id)
      redis.call('HDEL', KEYS[3], id)
      redis.call('HDEL', KEYS[4], id)
      if payload then
        redis.call('LPUSH', KEYS[5], payload)
      end
    end
  end
end
return reclaimed
`;

const PROMOTE_DELAYED_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #due == 0 then return 0 end
local promoted = 0
for _, id in ipairs(due) do
  if redis.call('ZREM', KEYS[2], id) == 1 then
    redis.call('LPUSH', KEYS[1], id)
    promoted = promoted + 1
  end
end
return promoted
`;

interface StoredGarnetEnvelope {
  readonly id: string;
  readonly message: SagaMessage;
  readonly headers: Record<string, string>;
  readonly publishedAt: string;
}

interface GarnetTopicKeys {
  readonly ready: string;
  readonly inflight: string;
  readonly payloads: string;
  readonly attempts: string;
  readonly dlq: string;
  readonly delayed: string;
  readonly notify: string;
  readonly processingFallback: string;
}

/**
 * Fixed Garnet 2.2.14 (`--lua --lua-transaction-mode`) `SagaTransportPort` eliminating
 * `GarnetListTransport`'s orphaned per-UUID `processingKey` bug (`N9`) by managing a shared
 * topic-scoped `inflight` ZSET lease + `PUBLISH/SUBSCRIBE` instant wakeup, with automatic
 * fallback to direct `BLMOVE` + ZSET lease if Lua scripting is rejected.
 */
export class GarnetLuaTransport implements SagaTransportPort {
  readonly id = 'garnet-lua-transport';
  readonly #garnetUrl: string;
  readonly #keyPrefix: string;
  readonly #consumerId: string;
  readonly #concurrency: number;
  readonly #claimBatchSize: number;
  readonly #leaseMs: number;
  readonly #reclaimIntervalMs: number;
  readonly #delayedPollMs: number;
  readonly #maxRetries: number;

  #cmdClient: Redis | null = null;
  #subClient: Redis | null = null;
  #running = false;
  #luaFailed = false;
  #fallbackReason: string | undefined;

  #shas: {
    enqueue: string;
    enqueueDelayed: string;
    claimBatch: string;
    ack: string;
    nack: string;
    reclaim: string;
    promoteDelayed: string;
  } | null = null;

  readonly #subscriptions = new Map<string, GarnetTopicSubscription>();

  ackedCount = 0;
  reclaimedCount = 0;
  redeliveredCount = 0;
  deadLetteredCount = 0;

  constructor(options: GarnetLuaTransportOptions) {
    this.#garnetUrl = options.garnetUrl;
    this.#keyPrefix = options.keyPrefix ?? 'saga-garnet:';
    this.#consumerId = options.consumerId ?? `garnet-worker-${crypto.randomUUID().slice(0, 8)}`;
    this.#concurrency = Math.max(1, options.concurrency ?? 16);
    this.#claimBatchSize = Math.max(1, options.claimBatchSize ?? 2);
    this.#leaseMs = Math.max(150, options.leaseMs ?? 500);
    this.#reclaimIntervalMs = Math.max(50, options.reclaimIntervalMs ?? 150);
    this.#delayedPollMs = Math.max(15, options.delayedPollMs ?? 25);
    this.#maxRetries = Math.max(1, options.maxRetries ?? 5);
  }

  get fallbackUsed(): boolean {
    return this.#luaFailed;
  }

  get fallbackReason(): string | undefined {
    return this.#fallbackReason;
  }

  #keys(topic: string): GarnetTopicKeys {
    const p = `${this.#keyPrefix}${topic}:`;
    return {
      ready: `${p}ready`,
      inflight: `${p}inflight`,
      payloads: `${p}payloads`,
      attempts: `${p}attempts`,
      dlq: `${p}dlq`,
      delayed: `${p}delayed`,
      notify: `${p}notify`,
      processingFallback: `${p}processing`,
    };
  }

  #makeClient(name: string): Redis {
    const client = new Redis(this.#garnetUrl, {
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
    this.#cmdClient = this.#makeClient(`${this.#consumerId}:cmd`);
    this.#subClient = this.#makeClient(`${this.#consumerId}:sub`);
    await Promise.all([this.#cmdClient.connect(), this.#subClient.connect()]);
    await this.#cmdClient.ping();

    try {
      const [
        enqueue,
        enqueueDelayed,
        claimBatch,
        ack,
        nack,
        reclaim,
        promoteDelayed,
      ] = await Promise.all([
        this.#cmdClient.script('LOAD', ENQUEUE_SCRIPT) as Promise<string>,
        this.#cmdClient.script('LOAD', ENQUEUE_DELAYED_SCRIPT) as Promise<string>,
        this.#cmdClient.script('LOAD', CLAIM_BATCH_SCRIPT) as Promise<string>,
        this.#cmdClient.script('LOAD', ACK_SCRIPT) as Promise<string>,
        this.#cmdClient.script('LOAD', NACK_SCRIPT) as Promise<string>,
        this.#cmdClient.script('LOAD', RECLAIM_SCRIPT) as Promise<string>,
        this.#cmdClient.script('LOAD', PROMOTE_DELAYED_SCRIPT) as Promise<string>,
      ]);
      this.#shas = { enqueue, enqueueDelayed, claimBatch, ack, nack, reclaim, promoteDelayed };
    } catch (err) {
      this.#luaFailed = true;
      this.#fallbackReason = err instanceof Error ? err.message : String(err);
    }

    this.#subClient.on('message', (channel: string) => {
      for (const [topic, sub] of this.#subscriptions) {
        if (channel === this.#keys(topic).notify) {
          sub.wake();
        }
      }
    });

    this.#running = true;
  }

  async stop(_reason?: string): Promise<void> {
    this.#running = false;
    for (const sub of this.#subscriptions.values()) {
      await sub.stop();
    }
    this.#subscriptions.clear();
    if (this.#subClient) {
      this.#subClient.disconnect();
      this.#subClient = null;
    }
    if (this.#cmdClient) {
      await this.#cmdClient.quit().catch(() => {
        this.#cmdClient?.disconnect();
      });
      this.#cmdClient = null;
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
    if (!cmd) throw new Error('GarnetLuaTransport is not started');
    const keys = this.#keys(topic);
    const id = message.id || crypto.randomUUID();
    const encoded = JSON.stringify({
      id,
      message,
      headers,
      publishedAt: new Date().toISOString(),
    } satisfies StoredGarnetEnvelope);
    const delayClamped = Math.max(0, Math.floor(delayMs));

    if (!this.#luaFailed && this.#shas) {
      try {
        if (delayClamped > 0) {
          await cmd.evalsha(
            this.#shas.enqueueDelayed,
            3,
            keys.delayed,
            keys.payloads,
            keys.attempts,
            id,
            encoded,
            '1',
            String(Date.now() + delayClamped),
          );
          return;
        }
        await cmd.pipeline()
          .evalsha(this.#shas.enqueue, 3, keys.ready, keys.payloads, keys.attempts, id, encoded, '1')
          .publish(keys.notify, '1')
          .exec();
        return;
      } catch (err) {
        this.#luaFailed = true;
        this.#fallbackReason = err instanceof Error ? err.message : String(err);
      }
    }

    // Fallback: direct non-Lua Garnet commands + ZSET lease
    const pipe = cmd.pipeline()
      .hset(keys.payloads, id, encoded)
      .hset(keys.attempts, id, '1');
    if (delayClamped > 0) {
      pipe.zadd(keys.delayed, Date.now() + delayClamped, id);
    } else {
      pipe.lpush(keys.ready, id).publish(keys.notify, '1');
    }
    await pipe.exec();
  }

  async subscribe(topic: string, handler: SagaTransportHandler): Promise<SagaTransportSubscription> {
    if (!this.#running) await this.start();
    const existing = this.#subscriptions.get(topic);
    if (existing) return existing;

    const keys = this.#keys(topic);
    await this.#subClient!.subscribe(keys.notify);

    const blockingFallback = this.#makeClient(`${this.#consumerId}:blmove:${topic}`);
    await blockingFallback.connect();

    const sub = new GarnetTopicSubscription({
      topic,
      keys,
      handler,
      cmd: this.#cmdClient!,
      blockingFallback,
      isLuaDisabled: () => this.#luaFailed || !this.#shas,
      markLuaFailed: (reason) => {
        this.#luaFailed = true;
        this.#fallbackReason = reason;
      },
      getShas: () => this.#shas,
      concurrency: this.#concurrency,
      claimBatchSize: this.#claimBatchSize,
      leaseMs: this.#leaseMs,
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
    const k = this.#keys(topic);
    const [ready, delayed, dlq] = await Promise.all([
      this.#cmdClient.llen(k.ready).catch(() => 0),
      this.#cmdClient.zcard(k.delayed).catch(() => 0),
      this.#cmdClient.llen(k.dlq).catch(() => 0),
    ]);
    return { ready, delayed, dlq };
  }
}

class GarnetTopicSubscription implements SagaTransportSubscription {
  readonly topic: string;
  readonly #keys: GarnetTopicKeys;
  readonly #handler: SagaTransportHandler;
  readonly #cmd: Redis;
  readonly #blockingFallback: Redis;
  readonly #isLuaDisabled: () => boolean;
  readonly #markLuaFailed: (reason: string) => void;
  readonly #getShas: () => {
    enqueue: string;
    enqueueDelayed: string;
    claimBatch: string;
    ack: string;
    nack: string;
    reclaim: string;
    promoteDelayed: string;
  } | null;
  readonly #concurrency: number;
  readonly #claimBatchSize: number;
  readonly #leaseMs: number;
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
  #woken = false;
  #wakeResolve: (() => void) | null = null;
  #reclaimTimer: ReturnType<typeof setInterval> | null = null;
  #delayedTimer: ReturnType<typeof setInterval> | null = null;
  #loopPromise: Promise<void> | null = null;
  readonly #inflightTasks = new Set<Promise<void>>();

  constructor(opts: {
    topic: string;
    keys: GarnetTopicKeys;
    handler: SagaTransportHandler;
    cmd: Redis;
    blockingFallback: Redis;
    isLuaDisabled: () => boolean;
    markLuaFailed: (reason: string) => void;
    getShas: () => {
      enqueue: string;
      enqueueDelayed: string;
      claimBatch: string;
      ack: string;
      nack: string;
      reclaim: string;
      promoteDelayed: string;
    } | null;
    concurrency: number;
    claimBatchSize: number;
    leaseMs: number;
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
    this.#keys = opts.keys;
    this.#handler = opts.handler;
    this.#cmd = opts.cmd;
    this.#blockingFallback = opts.blockingFallback;
    this.#isLuaDisabled = opts.isLuaDisabled;
    this.#markLuaFailed = opts.markLuaFailed;
    this.#getShas = opts.getShas;
    this.#concurrency = opts.concurrency;
    this.#claimBatchSize = opts.claimBatchSize;
    this.#leaseMs = opts.leaseMs;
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
      void this.#reclaimExpired().catch(() => {});
      this.wake();
    }, this.#reclaimIntervalMs);
    this.#loopPromise = this.#runLoop();
  }

  wake(): void {
    this.#woken = true;
    const res = this.#wakeResolve;
    if (res) {
      this.#wakeResolve = null;
      res();
    }
  }

  async #waitForWake(): Promise<void> {
    if (this.#woken) {
      this.#woken = false;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#wakeResolve = resolve;
    });
    this.#woken = false;
  }

  async #promoteDelayed(): Promise<void> {
    if (!this.#active) return;
    const now = String(Date.now());
    const shas = this.#getShas();
    if (!this.#isLuaDisabled() && shas) {
      try {
        const promoted = Number(
          await this.#cmd.evalsha(shas.promoteDelayed, 2, this.#keys.ready, this.#keys.delayed, now, '64'),
        );
        if (promoted > 0) {
          await this.#cmd.publish(this.#keys.notify, '1');
          this.wake();
        }
        return;
      } catch (err) {
        this.#markLuaFailed(err instanceof Error ? err.message : String(err));
      }
    }
    const due = await this.#cmd.zrangebyscore(this.#keys.delayed, '-inf', now, 'LIMIT', 0, 64);
    let promoted = 0;
    for (const id of due) {
      if (await this.#cmd.zrem(this.#keys.delayed, id) === 1) {
        await this.#cmd.lpush(this.#keys.ready, id);
        promoted++;
      }
    }
    if (promoted > 0) {
      await this.#cmd.publish(this.#keys.notify, '1');
      this.wake();
    }
  }

  async #reclaimExpired(): Promise<void> {
    if (!this.#active) return;
    const now = String(Date.now());
    const shas = this.#getShas();
    if (!this.#isLuaDisabled() && shas) {
      try {
        const reclaimed = Number(
          await this.#cmd.evalsha(
            shas.reclaim,
            5,
            this.#keys.ready,
            this.#keys.inflight,
            this.#keys.payloads,
            this.#keys.attempts,
            this.#keys.dlq,
            now,
            '32',
            String(this.#maxRetries),
          ),
        );
        if (reclaimed > 0) {
          for (let i = 0; i < reclaimed; i++) this.#callbacks.onReclaim();
          await this.#cmd.publish(this.#keys.notify, '1');
          this.wake();
        }
        return;
      } catch (err) {
        this.#markLuaFailed(err instanceof Error ? err.message : String(err));
      }
    }
    // Fallback reclaim via ZRANGEBYSCORE + atomic ZREM
    const due = await this.#cmd.zrangebyscore(this.#keys.inflight, '-inf', now, 'LIMIT', 0, 32);
    let reclaimed = 0;
    for (const id of due) {
      if (await this.#cmd.zrem(this.#keys.inflight, id) === 1) {
        const nextAttempts = await this.#cmd.hincrby(this.#keys.attempts, id, 1);
        if (nextAttempts <= this.#maxRetries) {
          await this.#cmd.lpush(this.#keys.ready, id);
          this.#callbacks.onReclaim();
          reclaimed++;
        } else {
          const payload = await this.#cmd.hget(this.#keys.payloads, id);
          await this.#cmd.hdel(this.#keys.payloads, id);
          await this.#cmd.hdel(this.#keys.attempts, id);
          if (payload) await this.#cmd.lpush(this.#keys.dlq, payload);
          this.#callbacks.onDeadLetter();
        }
      }
    }
    if (reclaimed > 0) {
      await this.#cmd.publish(this.#keys.notify, '1');
      this.wake();
    }
  }

  async #runLoop(): Promise<void> {
    while (this.#active) {
      if (this.#inflight >= this.#concurrency) {
        await this.#waitForWake();
        continue;
      }

      const shas = this.#getShas();
      if (!this.#isLuaDisabled() && shas) {
        const batch = Math.max(1, Math.min(this.#concurrency - this.#inflight, this.#claimBatchSize));
        let raw: unknown[];
        try {
          raw = await this.#cmd.evalsha(
            shas.claimBatch,
            4,
            this.#keys.ready,
            this.#keys.inflight,
            this.#keys.payloads,
            this.#keys.attempts,
            String(Date.now() + this.#leaseMs),
            String(batch),
          ) as unknown[];
        } catch (err) {
          if (!this.#active) break;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('NOSCRIPT')) {
            this.#markLuaFailed(msg);
          } else {
            this.#markLuaFailed(msg);
          }
          continue;
        }

        if (!Array.isArray(raw) || raw.length === 0) {
          await this.#waitForWake();
          continue;
        }

        const count = Math.floor(raw.length / 3);
        for (let i = 0; i < count; i++) {
          const id = String(raw[i * 3]);
          const data = String(raw[i * 3 + 1]);
          const attempts = Number(raw[i * 3 + 2] ?? '1') || 1;
          this.#dispatchItem(id, data, attempts, false);
        }

        if (count === batch && this.#inflight < this.#concurrency) {
          continue;
        }
        continue;
      }

      // Fallback path: BLMOVE ready -> processing + shared ZSET lease
      let movedId: string | null = null;
      try {
        movedId = await this.#blockingFallback.blmove(
          this.#keys.ready,
          this.#keys.processingFallback,
          'RIGHT',
          'LEFT',
          1,
        );
      } catch {
        if (!this.#active) break;
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      if (!movedId) continue;
      await this.#cmd.zadd(this.#keys.inflight, Date.now() + this.#leaseMs, movedId);
      const [data, attemptsStr] = await Promise.all([
        this.#cmd.hget(this.#keys.payloads, movedId),
        this.#cmd.hget(this.#keys.attempts, movedId),
      ]);
      await this.#cmd.lrem(this.#keys.processingFallback, 1, movedId);
      if (!data) {
        await this.#cmd.zrem(this.#keys.inflight, movedId);
        continue;
      }
      this.#dispatchItem(movedId, data, Number(attemptsStr ?? '1') || 1, true);
    }
  }

  #dispatchItem(id: string, data: string, attempts: number, fallbackMode: boolean): void {
    const task = this.#processItem(id, data, attempts, fallbackMode).finally(() => {
      this.#inflightTasks.delete(task);
    });
    this.#inflightTasks.add(task);
  }

  async #processItem(
    id: string,
    data: string,
    attempts: number,
    _fallbackMode: boolean,
  ): Promise<void> {
    if (attempts > 1) {
      this.#callbacks.onRedelivery();
    }
    const parsed = JSON.parse(data) as StoredGarnetEnvelope;
    const shas = this.#getShas();

    this.#inflight++;
    let settled = false;

    const ack: SagaTransportAck = {
      ack: async () => {
        if (settled) return;
        settled = true;
        if (!this.#isLuaDisabled() && shas) {
          await this.#cmd.evalsha(
            shas.ack,
            3,
            this.#keys.inflight,
            this.#keys.payloads,
            this.#keys.attempts,
            id,
            String(attempts),
          );
        } else {
          const curAttempts = await this.#cmd.hget(this.#keys.attempts, id);
          if (curAttempts === String(attempts)) {
            await this.#cmd.pipeline()
              .zrem(this.#keys.inflight, id)
              .hdel(this.#keys.payloads, id)
              .hdel(this.#keys.attempts, id)
              .exec();
          }
        }
        this.#callbacks.onAck();
      },
      nack: async (reason?: string) => {
        if (settled) return;
        settled = true;
        const shouldRequeue = !(reason?.startsWith('dead_letter:') ?? false);
        if (!this.#isLuaDisabled() && shas) {
          const outcome = Number(
            await this.#cmd.evalsha(
              shas.nack,
              5,
              this.#keys.ready,
              this.#keys.inflight,
              this.#keys.payloads,
              this.#keys.attempts,
              this.#keys.dlq,
              id,
              String(this.#maxRetries),
              shouldRequeue ? '1' : '0',
              String(attempts),
            ),
          );
          if (outcome === 1) {
            await this.#cmd.publish(this.#keys.notify, '1');
            this.wake();
          } else if (outcome === 2) {
            this.#callbacks.onDeadLetter();
          }
          return;
        }
        if (await this.#cmd.zrem(this.#keys.inflight, id) === 1) {
          const nextAttempts = await this.#cmd.hincrby(this.#keys.attempts, id, 1);
          if (shouldRequeue && nextAttempts <= this.#maxRetries) {
            await this.#cmd.pipeline().lpush(this.#keys.ready, id).publish(this.#keys.notify, '1').exec();
            this.wake();
          } else {
            await this.#cmd.pipeline()
              .hdel(this.#keys.payloads, id)
              .hdel(this.#keys.attempts, id)
              .lpush(this.#keys.dlq, data)
              .exec();
            this.#callbacks.onDeadLetter();
          }
        }
      },
    };

    const msg: SagaTransportMessage = {
      topic: this.topic,
      message: parsed.message,
      receivedAt: new Date(parsed.publishedAt),
      deliveryAttempt: attempts,
    };

    try {
      await this.#handler(msg, ack);
      if (!settled) {
        await ack.ack();
      }
    } catch (err) {
      if (!settled) {
        const prefix = attempts >= this.#maxRetries ? 'dead_letter:' : '';
        await ack.nack(`${prefix}${err instanceof Error ? err.message : String(err)}`).catch(
          () => {},
        );
      }
    } finally {
      this.#inflight--;
      this.wake();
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
    this.wake();
    this.#blockingFallback.disconnect();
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
