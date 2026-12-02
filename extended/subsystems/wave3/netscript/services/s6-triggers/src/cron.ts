import { createScheduler } from '@netscript/cron';
import { Redis } from 'ioredis';
import { Pool } from 'pg';

export interface CronStatsSnapshot {
  readonly replicaId: string;
  readonly localExecutions: number;
  readonly totalClusterExecutions: number;
  readonly distinctTicks: number;
  readonly duplicateTickExecutions: number;
  readonly jitterMs: { readonly p50: number; readonly p99: number };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export async function createS6DistributedCron(options: {
  readonly replicaId: string;
  readonly intervalMs: number;
  readonly redisUrl?: string;
  readonly databaseUrl?: string;
}) {
  const scheduler = createScheduler({ provider: 'memory' });
  let localExecutions = 0;
  const jitterSamples: number[] = [];

  let redis: Redis | undefined;
  let pgPool: Pool | undefined;
  const localSlots = new Map<number, number>();

  if (options.redisUrl) {
    redis = new Redis(options.redisUrl);
    redis.on('error', () => {});
  } else if (options.databaseUrl) {
    pgPool = new Pool({ connectionString: options.databaseUrl, max: 5 });
    await pgPool.query(
      'CREATE TABLE IF NOT EXISTS s6_cron_slots (slot BIGINT PRIMARY KEY, replica_id TEXT NOT NULL, executions INT NOT NULL DEFAULT 1)',
    );
  }

  let currentSlotJitter = 0;
  scheduler.schedule(
    's6-singleton-cron',
    '* * * * *',
    () => {
      localExecutions += 1;
      jitterSamples.push(currentSlotJitter);
    },
    { enabled: true },
  );

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function tryRunSlot(slot: number): Promise<void> {
    const slotStartMs = slot * options.intervalMs;
    const jitter = Math.max(0, Date.now() - slotStartMs);

    if (redis) {
      const lockKey = `wave3:s6:cron:lock:${slot}`;
      const acquired = await redis.set(
        lockKey,
        options.replicaId,
        'PX',
        Math.max(options.intervalMs * 30, 15_000),
        'NX',
      );
      if (acquired === 'OK') {
        await redis.hincrby('wave3:s6:cron:slot_counts', String(slot), 1);
        currentSlotJitter = jitter;
        await scheduler.trigger('s6-singleton-cron');
      }
      return;
    }

    if (pgPool) {
      const res = await pgPool.query(
        'INSERT INTO s6_cron_slots (slot, replica_id, executions) VALUES ($1, $2, 1) ON CONFLICT (slot) DO NOTHING RETURNING slot',
        [slot, options.replicaId],
      );
      if ((res.rowCount ?? 0) === 1) {
        currentSlotJitter = jitter;
        await scheduler.trigger('s6-singleton-cron');
      }
      return;
    }

    if (!localSlots.has(slot)) {
      localSlots.set(slot, 1);
      currentSlotJitter = jitter;
      await scheduler.trigger('s6-singleton-cron');
    }
  }

  const scheduleNext = (afterSlot: number) => {
    if (stopped) return;
    const nextSlot = Math.max(afterSlot + 1, Math.floor(Date.now() / options.intervalMs) + 1);
    const waitMs = Math.max(1, nextSlot * options.intervalMs - Date.now());
    timer = setTimeout(async () => {
      if (stopped) return;
      try {
        await tryRunSlot(nextSlot);
      } catch {
        // Ignore transient connection hiccups during shutdown/startup.
      }
      scheduleNext(nextSlot);
    }, waitMs);
  };

  scheduleNext(Math.floor(Date.now() / options.intervalMs));

  return {
    async stats(): Promise<CronStatsSnapshot> {
      const sorted = [...jitterSamples].sort((a, b) => a - b);
      const jitterMs = { p50: percentile(sorted, 50), p99: percentile(sorted, 99) };

      if (redis) {
        const counts = await redis.hgetall('wave3:s6:cron:slot_counts');
        const entries = Object.values(counts).map((v) => Number.parseInt(v, 10) || 0);
        const distinctTicks = entries.length;
        let totalClusterExecutions = 0;
        let duplicateTickExecutions = 0;
        for (const c of entries) {
          totalClusterExecutions += c;
          if (c > 1) duplicateTickExecutions += c - 1;
        }
        return {
          replicaId: options.replicaId,
          localExecutions,
          totalClusterExecutions,
          distinctTicks,
          duplicateTickExecutions,
          jitterMs,
        };
      }

      if (pgPool) {
        const res = await pgPool.query(
          'SELECT COUNT(*)::int AS distinct_ticks, COALESCE(SUM(executions), 0)::int AS total_execs, COALESCE(SUM(GREATEST(executions - 1, 0)), 0)::int AS dupes FROM s6_cron_slots',
        );
        const row = res.rows[0] ?? {};
        return {
          replicaId: options.replicaId,
          localExecutions,
          totalClusterExecutions: Number(row.total_execs ?? 0),
          distinctTicks: Number(row.distinct_ticks ?? 0),
          duplicateTickExecutions: Number(row.dupes ?? 0),
          jitterMs,
        };
      }

      return {
        replicaId: options.replicaId,
        localExecutions,
        totalClusterExecutions: localSlots.size,
        distinctTicks: localSlots.size,
        duplicateTickExecutions: 0,
        jitterMs,
      };
    },
    async close() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await scheduler.stop();
      if (redis) await redis.quit().catch(() => {});
      if (pgPool) await pgPool.end().catch(() => {});
    },
  };
}
