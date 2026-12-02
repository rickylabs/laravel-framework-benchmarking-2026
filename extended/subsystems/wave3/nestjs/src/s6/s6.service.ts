import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request } from "express";
import type { RawBodyRequest } from "@nestjs/common";
import {
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import Redis from "ioredis";

export interface WatcherStatsDto {
  watchDir: string;
  mutationsIssued: number;
  eventsSeen: number;
  coalescedCount: number;
  p50Ms: number;
  p99Ms: number;
  settled: boolean;
}

export interface CronStatsDto {
  replicaId: string;
  localExecutions: number;
  totalClusterExecutions: number;
  distinctTicks: number;
  duplicateTickExecutions: number;
  jitterMs: { p50: number; p99: number };
}

const K_CRON_TICKS = "wave3:s6:cron:ticks";
const K_CRON_TOTAL = "wave3:s6:cron:total";
const K_CRON_DUPS = "wave3:s6:cron:dups";

const LUA_RECORD_CRON_TICK = `
local added = redis.call("SADD", KEYS[1], ARGV[1])
if added == 0 then
  redis.call("INCR", KEYS[3])
  return 0
end
redis.call("INCR", KEYS[2])
return 1
`;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function calcPercentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Number(sorted[idx].toFixed(2));
}

function headerStr(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return String(val[0] ?? "");
  return typeof val === "string" ? val : "";
}

@Injectable()
export class S6Service implements OnModuleInit, OnModuleDestroy {
  private readonly webhookSecret =
    process.env.WEBHOOK_SECRET || "wave3-webhook-secret";
  private readonly watchDir = process.env.WATCH_DIR || "/tmp/wave3-watch";
  private readonly cronIntervalMs = parsePositiveInt(
    process.env.CRON_INTERVAL_MS,
    500,
  );
  private readonly replicaId =
    process.env.REPLICA_ID || process.env.HOSTNAME || os.hostname();
  private readonly redisUrl = process.env.REDIS_URL || "redis://redis:6379";

  private redis!: Redis;
  private watcher: fs.FSWatcher | null = null;
  private cronTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private mutationsIssued = 0;
  private eventsSeen = 0;
  private coalescedCount = 0;
  private burstInProgress = false;
  private lastEventAtMs = 0;
  private settled = true;
  private settleTimer: NodeJS.Timeout | null = null;
  private readonly lastMutationMsByFile = new Map<string, number>();
  private readonly debounceByFile = new Map<string, NodeJS.Timeout>();
  private readonly watchLatencies: number[] = [];

  private localCronExecutions = 0;
  private readonly cronJitters: number[] = [];
  private lastTickSeen = -1;

  onModuleInit(): void {
    this.redis = new Redis(this.redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: false,
    });

    fs.mkdirSync(this.watchDir, { recursive: true });
    this.watcher = fs.watch(this.watchDir, (_eventType, filename) => {
      const name = typeof filename === "string" && filename ? filename : "default";
      this.eventsSeen++;
      const now = performance.now();
      this.lastEventAtMs = now;
      this.settled = false;
      this.scheduleSettleCheck();

      const existing = this.debounceByFile.get(name);
      if (existing) {
        clearTimeout(existing);
      }
      const timer = setTimeout(() => {
        this.debounceByFile.delete(name);
        this.coalescedCount++;
        const writeMs = this.lastMutationMsByFile.get(name);
        if (writeMs !== undefined) {
          this.watchLatencies.push(Math.max(0, performance.now() - writeMs));
          if (this.watchLatencies.length > 2000) {
            this.watchLatencies.shift();
          }
        }
        this.scheduleSettleCheck();
      }, 25);
      timer.unref();
      this.debounceByFile.set(name, timer);
    });

    this.scheduleNextCronTick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.cronTimer) {
      clearTimeout(this.cronTimer);
      this.cronTimer = null;
    }
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    for (const t of this.debounceByFile.values()) {
      clearTimeout(t);
    }
    this.debounceByFile.clear();
    this.watcher?.close();
    await this.redis?.quit().catch(() => {});
  }

  private scheduleSettleCheck(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
    }
    this.settleTimer = setTimeout(() => {
      if (
        !this.burstInProgress &&
        this.debounceByFile.size === 0 &&
        performance.now() - this.lastEventAtMs >= 100
      ) {
        this.settled = true;
      } else {
        this.scheduleSettleCheck();
      }
    }, 120);
    this.settleTimer.unref();
  }

  private scheduleNextCronTick(): void {
    if (this.stopped) return;
    const now = Date.now();
    const curSlot = Math.floor(now / this.cronIntervalMs);
    const nextSlot = curSlot <= this.lastTickSeen ? this.lastTickSeen + 1 : curSlot + 1;
    const targetMs = nextSlot * this.cronIntervalMs + (Math.floor(Math.random() * 4));
    const delay = Math.max(1, targetMs - now);

    this.cronTimer = setTimeout(() => {
      void this.runCronTick(nextSlot);
    }, delay);
    this.cronTimer.unref();
  }

  private async runCronTick(expectedSlot: number): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const slot = Math.max(expectedSlot, Math.floor(now / this.cronIntervalMs));
    this.lastTickSeen = slot;
    const jitter = Math.max(0, now - slot * this.cronIntervalMs);

    try {
      const lockRes = await this.redis.set(
        `wave3:s6:cron:lock:${slot}`,
        this.replicaId,
        "PX",
        Math.max(15_000, this.cronIntervalMs * 10),
        "NX",
      );
      if (lockRes === "OK") {
        const recorded = await this.redis.eval(
          LUA_RECORD_CRON_TICK,
          3,
          K_CRON_TICKS,
          K_CRON_TOTAL,
          K_CRON_DUPS,
          String(slot),
        );
        if (Number(recorded) === 1) {
          this.localCronExecutions++;
          this.cronJitters.push(jitter);
        }
      }
    } catch {
      // Transient redis timeout will retry next slot.
    } finally {
      this.scheduleNextCronTick();
    }
  }

  async ingestWebhook(req: RawBodyRequest<Request>): Promise<{
    httpStatus: number;
    body: { accepted: true; deliveryId: string; duplicate: boolean };
  }> {
    const sigHeader = headerStr(req.headers, "x-signature-256").trim();
    const tsHeader = headerStr(req.headers, "x-timestamp").trim();
    const deliveryId = headerStr(req.headers, "x-delivery-id").trim();

    if (!sigHeader || !tsHeader || !deliveryId) {
      throw new UnauthorizedException({
        code: "UNAUTHORIZED",
        message: "Missing webhook signature, timestamp, or delivery id.",
      });
    }

    const ts = Number.parseInt(tsHeader, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > 60) {
      throw new UnauthorizedException({
        code: "UNAUTHORIZED",
        message: "Stale or invalid webhook timestamp.",
      });
    }

    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), "utf8");
    const expectedHex = createHmac("sha256", this.webhookSecret)
      .update(rawBody)
      .digest("hex");
    const expectedHeader = `sha256=${expectedHex}`;

    const providedBuf = Buffer.from(sigHeader, "utf8");
    const expectedBuf = Buffer.from(expectedHeader, "utf8");
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new UnauthorizedException({
        code: "UNAUTHORIZED",
        message: "Invalid webhook HMAC signature.",
      });
    }

    const setRes = await this.redis.set(
      `wave3:s6:dlv:${deliveryId}`,
      "1",
      "EX",
      3600,
      "NX",
    );
    if (setRes === "OK") {
      return {
        httpStatus: 202,
        body: { accepted: true, deliveryId, duplicate: false },
      };
    }

    return {
      httpStatus: 200,
      body: { accepted: true, deliveryId, duplicate: true },
    };
  }

  async triggerWatcherBurst(body: {
    files?: unknown;
    mutations?: unknown;
  }): Promise<{ started: true; files: number; mutations: number }> {
    const fRaw = Number(body.files ?? 50);
    const mRaw = Number(body.mutations ?? 1000);
    const files = Number.isSafeInteger(fRaw) && fRaw >= 1 && fRaw <= 500 ? fRaw : 50;
    const mutations =
      Number.isSafeInteger(mRaw) && mRaw >= 1 && mRaw <= 10_000 ? mRaw : 1000;

    this.burstInProgress = true;
    this.settled = false;
    this.mutationsIssued += mutations;

    const batchSize = 25;
    try {
      for (let i = 0; i < mutations; i += batchSize) {
        const end = Math.min(mutations, i + batchSize);
        const ops: Array<Promise<void>> = [];
        for (let m = i; m < end; m++) {
          const name = `f-${m % files}.txt`;
          const full = path.join(this.watchDir, name);
          this.lastMutationMsByFile.set(name, performance.now());
          ops.push(fsp.writeFile(full, `${m}\n`));
        }
        await Promise.all(ops);
      }
    } finally {
      this.burstInProgress = false;
      this.lastEventAtMs = performance.now();
      this.scheduleSettleCheck();
    }

    return { started: true, files, mutations };
  }

  getWatcherStats(): WatcherStatsDto {
    return {
      watchDir: this.watchDir,
      mutationsIssued: this.mutationsIssued,
      eventsSeen: this.eventsSeen,
      coalescedCount: this.coalescedCount,
      p50Ms: calcPercentile(this.watchLatencies, 50),
      p99Ms: calcPercentile(this.watchLatencies, 99),
      settled: this.settled,
    };
  }

  async getCronStats(): Promise<CronStatsDto> {
    const [distinctTicks, totalCluster, dups] = await Promise.all([
      this.redis.scard(K_CRON_TICKS),
      this.redis.get(K_CRON_TOTAL),
      this.redis.get(K_CRON_DUPS),
    ]);
    return {
      replicaId: this.replicaId,
      localExecutions: this.localCronExecutions,
      totalClusterExecutions: Number(totalCluster ?? 0),
      distinctTicks: Number(distinctTicks ?? 0),
      duplicateTickExecutions: Number(dups ?? 0),
      jitterMs: {
        p50: calcPercentile(this.cronJitters, 50),
        p99: calcPercentile(this.cronJitters, 99),
      },
    };
  }
}
