import { Client, type Pool } from 'pg';
import type { SagaCorrelationKey, SagaMessage } from '@netscript/plugin-sagas-core';
import type {
  SagaTransportAck,
  SagaTransportHandler,
  SagaTransportMessage,
  SagaTransportPort,
  SagaTransportSubscription,
} from '@netscript/plugin-sagas-core/ports';

export interface PgListenNotifyTransportOptions {
  readonly pool: Pool;
  readonly databaseUrl: string;
  readonly consumerId?: string;
  readonly concurrency?: number;
  readonly claimBatchSize?: number;
  readonly leaseMs?: number;
  readonly sweepIntervalMs?: number;
  readonly maxRetries?: number;
  readonly channelName?: string;
}

const PG_QUEUE_DDL = `
CREATE TABLE IF NOT EXISTS saga_pg_queue (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  envelope JSONB NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_saga_pg_queue_claim
  ON saga_pg_queue (topic, available_at, locked_until, created_at);
CREATE TABLE IF NOT EXISTS saga_pg_dlq (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  envelope JSONB NOT NULL,
  reason TEXT,
  attempts INT NOT NULL DEFAULT 0,
  failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

interface StoredPgEnvelope {
  readonly id: string;
  readonly message: SagaMessage;
  readonly headers: Record<string, string>;
  readonly publishedAt: string;
}

/**
 * Native PostgreSQL `FOR UPDATE SKIP LOCKED` + `LISTEN/NOTIFY` SagaTransportPort
 * with atomic SQL delayed scheduling (`available_at`) and fast lease reclamation.
 */
export class PgListenNotifyTransport implements SagaTransportPort {
  readonly id = 'pg-listen-notify-transport';
  readonly #pool: Pool;
  readonly #databaseUrl: string;
  readonly #consumerId: string;
  readonly #concurrency: number;
  readonly #claimBatchSize: number;
  readonly #leaseMs: number;
  readonly #sweepIntervalMs: number;
  readonly #maxRetries: number;
  readonly #channelName: string;

  #listenClient: Client | null = null;
  #running = false;
  #schemaReady = false;
  readonly #subscriptions = new Map<string, PgTopicSubscription>();

  ackedCount = 0;
  reclaimedCount = 0;
  redeliveredCount = 0;
  deadLetteredCount = 0;

  constructor(options: PgListenNotifyTransportOptions) {
    this.#pool = options.pool;
    this.#databaseUrl = options.databaseUrl;
    this.#consumerId = options.consumerId ?? `pg-consumer-${crypto.randomUUID().slice(0, 8)}`;
    this.#concurrency = Math.max(1, options.concurrency ?? 16);
    this.#claimBatchSize = Math.max(1, options.claimBatchSize ?? 2);
    this.#leaseMs = Math.max(150, options.leaseMs ?? 600);
    this.#sweepIntervalMs = Math.max(40, options.sweepIntervalMs ?? 120);
    this.#maxRetries = Math.max(1, options.maxRetries ?? 5);
    this.#channelName = options.channelName ?? 'saga_pg_queue';
  }

  async ensureSchema(): Promise<void> {
    if (this.#schemaReady) return;
    await this.#pool.query(PG_QUEUE_DDL);
    this.#schemaReady = true;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    await this.ensureSchema();
    this.#running = true;
    await this.#connectListener();
  }

  async stop(_reason?: string): Promise<void> {
    this.#running = false;
    for (const sub of this.#subscriptions.values()) {
      await sub.stop();
    }
    this.#subscriptions.clear();
    if (this.#listenClient) {
      const client = this.#listenClient;
      this.#listenClient = null;
      await client.end().catch(() => {});
    }
  }

  async #connectListener(): Promise<void> {
    const client = new Client({ connectionString: this.#databaseUrl });
    client.on('error', () => {
      if (this.#running && this.#listenClient === client) {
        this.#listenClient = null;
        setTimeout(() => {
          if (this.#running) void this.#connectListener().catch(() => {});
        }, 150);
      }
    });
    client.on('notification', (msg: { channel?: string; payload?: string }) => {
      if (!this.#running) return;
      if (msg.channel !== this.#channelName) return;
      const topic = msg.payload ?? '';
      if (topic) {
        this.#subscriptions.get(topic)?.wake();
      } else {
        for (const sub of this.#subscriptions.values()) sub.wake();
      }
    });
    await client.connect();
    await client.query(`LISTEN ${this.#channelName}`);
    this.#listenClient = client;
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
    await this.ensureSchema();
    const id = message.id || crypto.randomUUID();
    const delayClamped = Math.max(0, Math.floor(delayMs));
    const envelope: StoredPgEnvelope = {
      id,
      message,
      headers,
      publishedAt: new Date().toISOString(),
    };
    await this.#pool.query(
      `
      WITH ins AS (
        INSERT INTO saga_pg_queue (id, topic, envelope, available_at)
        VALUES ($1, $2, $3::jsonb, NOW() + ($4::int * interval '1 millisecond'))
        ON CONFLICT (id) DO NOTHING
        RETURNING topic
      )
      SELECT pg_notify($5, topic) FROM ins WHERE $4::int <= 0
      `,
      [id, topic, JSON.stringify(envelope), delayClamped, this.#channelName],
    );
    if (delayClamped > 0 && delayClamped <= 10_000) {
      setTimeout(() => {
        if (this.#running) {
          this.#subscriptions.get(topic)?.wake();
        }
      }, delayClamped + 5);
    }
  }

  subscribe(topic: string, handler: SagaTransportHandler): Promise<SagaTransportSubscription> {
    const existing = this.#subscriptions.get(topic);
    if (existing) return Promise.resolve(existing);

    const sub = new PgTopicSubscription({
      topic,
      handler,
      pool: this.#pool,
      consumerId: this.#consumerId,
      concurrency: this.#concurrency,
      claimBatchSize: this.#claimBatchSize,
      leaseMs: this.#leaseMs,
      sweepIntervalMs: this.#sweepIntervalMs,
      maxRetries: this.#maxRetries,
      channelName: this.#channelName,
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
    return Promise.resolve(sub);
  }

  async depths(topic: string): Promise<{ ready: number; delayed: number; dlq: number }> {
    const res = await this.#pool.query(
      `SELECT
         (SELECT COUNT(*) FILTER (WHERE topic = $1 AND available_at <= NOW() AND (locked_until IS NULL OR locked_until <= NOW()))::int FROM saga_pg_queue) AS ready,
         (SELECT COUNT(*) FILTER (WHERE topic = $1 AND available_at > NOW())::int FROM saga_pg_queue) AS delayed,
         (SELECT COUNT(*) FILTER (WHERE topic = $1)::int FROM saga_pg_dlq) AS dlq`,
      [topic],
    );
    const r = res.rows[0] ?? {};
    return {
      ready: Number(r.ready ?? 0),
      delayed: Number(r.delayed ?? 0),
      dlq: Number(r.dlq ?? 0),
    };
  }
}

class PgTopicSubscription implements SagaTransportSubscription {
  readonly topic: string;
  readonly #handler: SagaTransportHandler;
  readonly #pool: Pool;
  readonly #consumerId: string;
  readonly #concurrency: number;
  readonly #claimBatchSize: number;
  readonly #leaseMs: number;
  readonly #sweepIntervalMs: number;
  readonly #maxRetries: number;
  readonly #channelName: string;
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
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #loopPromise: Promise<void> | null = null;
  readonly #inflightPromises = new Set<Promise<void>>();

  constructor(opts: {
    topic: string;
    handler: SagaTransportHandler;
    pool: Pool;
    consumerId: string;
    concurrency: number;
    claimBatchSize: number;
    leaseMs: number;
    sweepIntervalMs: number;
    maxRetries: number;
    channelName: string;
    onAck: () => void;
    onReclaim: () => void;
    onRedelivery: () => void;
    onDeadLetter: () => void;
    onUnsubscribe: () => void;
  }) {
    this.topic = opts.topic;
    this.#handler = opts.handler;
    this.#pool = opts.pool;
    this.#consumerId = opts.consumerId;
    this.#concurrency = opts.concurrency;
    this.#claimBatchSize = opts.claimBatchSize;
    this.#leaseMs = opts.leaseMs;
    this.#sweepIntervalMs = opts.sweepIntervalMs;
    this.#maxRetries = opts.maxRetries;
    this.#channelName = opts.channelName;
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
    this.#sweepTimer = setInterval(() => this.wake(), this.#sweepIntervalMs);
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

  async #runLoop(): Promise<void> {
    while (this.#active) {
      if (this.#inflight >= this.#concurrency) {
        await this.#waitForWake();
        continue;
      }

      const freeSlots = this.#concurrency - this.#inflight;
      const limit = Math.max(1, Math.min(freeSlots, this.#claimBatchSize));
      let claimed: Array<{
        id: string;
        envelope: StoredPgEnvelope;
        attempts: number;
        was_reclaimed: boolean;
      }> = [];

      try {
        const res = await this.#pool.query(
          `
          WITH picked AS (
            SELECT id, (locked_until IS NOT NULL) AS was_locked
            FROM saga_pg_queue
            WHERE topic = $1
              AND available_at <= NOW()
              AND (locked_until IS NULL OR locked_until <= NOW())
            ORDER BY created_at ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
          )
          UPDATE saga_pg_queue q
          SET attempts = q.attempts + 1,
              locked_until = NOW() + ($3::int * interval '1 millisecond'),
              locked_by = $4
          FROM picked
          WHERE q.id = picked.id
          RETURNING q.id, q.envelope, q.attempts, picked.was_locked AS was_reclaimed
          `,
          [this.topic, limit, this.#leaseMs, this.#consumerId],
        );
        claimed = res.rows as typeof claimed;
      } catch {
        if (!this.#active) break;
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }

      if (claimed.length === 0) {
        await this.#waitForWake();
        continue;
      }

      for (const row of claimed) {
        const p = this.#dispatchRow(row).finally(() => {
          this.#inflightPromises.delete(p);
        });
        this.#inflightPromises.add(p);
      }

      if (claimed.length === limit && this.#inflight < this.#concurrency) {
        continue;
      }
    }
  }

  async #dispatchRow(row: {
    id: string;
    envelope: StoredPgEnvelope;
    attempts: number;
    was_reclaimed: boolean;
  }): Promise<void> {
    if (row.was_reclaimed) {
      this.#callbacks.onReclaim();
    }
    if (row.attempts > 1) {
      this.#callbacks.onRedelivery();
    }

    if (row.attempts > this.#maxRetries) {
      await this.#moveToDlq(row.id, row.envelope, 'max_retries_exceeded', row.attempts);
      this.#callbacks.onDeadLetter();
      return;
    }

    this.#inflight++;
    let settled = false;
    const ack: SagaTransportAck = {
      ack: async () => {
        if (settled) return;
        settled = true;
        await this.#pool.query(
          'DELETE FROM saga_pg_queue WHERE id = $1 AND locked_by = $2',
          [row.id, this.#consumerId],
        );
        this.#callbacks.onAck();
      },
      nack: async (reason?: string) => {
        if (settled) return;
        settled = true;
        const shouldDeadLetter = (reason?.startsWith('dead_letter:') ?? false) ||
          row.attempts >= this.#maxRetries;
        if (shouldDeadLetter) {
          await this.#moveToDlq(
            row.id,
            row.envelope,
            reason ?? 'nack_dead_letter',
            row.attempts,
          );
          this.#callbacks.onDeadLetter();
          return;
        }
        await this.#pool.query(
          `WITH upd AS (
             UPDATE saga_pg_queue
             SET locked_until = NULL, locked_by = NULL, available_at = NOW()
             WHERE id = $1 AND locked_by = $2
             RETURNING topic
           )
           SELECT pg_notify($3, topic) FROM upd`,
          [row.id, this.#consumerId, this.#channelName],
        );
      },
    };

    const transportMessage: SagaTransportMessage = {
      topic: this.topic,
      message: row.envelope.message,
      receivedAt: new Date(row.envelope.publishedAt),
      deliveryAttempt: row.attempts,
    };

    try {
      await this.#handler(transportMessage, ack);
      if (!settled) {
        await ack.ack();
      }
    } catch (err) {
      if (!settled) {
        const prefix = row.attempts >= this.#maxRetries ? 'dead_letter:' : '';
        await ack.nack(`${prefix}${err instanceof Error ? err.message : String(err)}`).catch(
          () => {},
        );
      }
    } finally {
      this.#inflight--;
      this.wake();
    }
  }

  async #moveToDlq(
    id: string,
    envelope: StoredPgEnvelope,
    reason: string,
    attempts: number,
  ): Promise<void> {
    await this.#pool.query(
      `WITH del AS (
         DELETE FROM saga_pg_queue WHERE id = $1 AND locked_by = $2
       )
       INSERT INTO saga_pg_dlq (id, topic, envelope, reason, attempts)
       VALUES ($1, $3, $4::jsonb, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [id, this.#consumerId, this.topic, JSON.stringify(envelope), reason, attempts],
    );
  }

  async stop(): Promise<void> {
    if (!this.#active) return;
    this.#active = false;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    this.wake();
    if (this.#loopPromise) {
      await this.#loopPromise.catch(() => {});
    }
    await Promise.allSettled([...this.#inflightPromises]);
    this.#callbacks.onUnsubscribe();
  }

  async unsubscribe(): Promise<void> {
    await this.stop();
    this.#callbacks.onUnsubscribe();
  }
}
