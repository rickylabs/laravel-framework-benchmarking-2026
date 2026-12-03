import { configureLogging } from "@netscript/logger";
import { createDurableSagaRuntime } from "@netscript/plugin-sagas/runtime";
import { createService } from "@netscript/service";
import { delay } from "@std/async";
import { Redis } from "ioredis";
import { Pool } from "pg";
import chirpPublishSaga from "./chirp-publish-saga.ts";
import { createKvPersistence } from "./kv-store.ts";
import {
  createPgPersistence,
  createPgPrismaSagaClient,
  ensureS3PostgresSchema,
} from "./pg-store.ts";
import {
  createRabbitMqSagaTransport,
  type RabbitMqConfirmMode,
  type RabbitMqQueueType,
} from "./rabbitmq-transport.ts";
import {
  createRedisPersistence,
  RedisSagaTransitionStore,
} from "./redis-store.ts";
import type { DomainPersistence, SagaRecord } from "./types.ts";

interface StepPayload {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly failStep3: boolean;
  readonly delayMs: number;
  readonly holdBeforeAckMs: number;
  readonly replyTopic?: string;
}

function resolveLogLevel(): "debug" | "info" | "warning" | "error" {
  const raw = (Deno.env.get("LOG_LEVEL") ?? "warning").toLowerCase();
  if (raw === "warn") return "warning";
  if (
    raw === "debug" ||
    raw === "info" ||
    raw === "warning" ||
    raw === "error"
  ) {
    return raw;
  }
  return "warning";
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: "text" });

  const command = Deno.env.get("WAVE3_COMMAND") ?? Deno.args[0] ?? "";
  if (command === "migrate") {
    const databaseUrl = Deno.env.get("DATABASE_URL");
    if (databaseUrl) {
      const pool = new Pool({ connectionString: databaseUrl, max: 2 });
      await ensureS3PostgresSchema(pool);
      await pool.end();
    }
    Deno.exit(0);
  }

  const port = parseIntEnv("PORT", 8000);
  const storeBackend = (Deno.env.get("SAGA_STORE") ?? "postgres") as
    | "postgres"
    | "redis"
    | "kv";
  const kvPath = Deno.env.get("DENO_KV_PATH") ?? "/var/lib/spike/s3.sqlite";
  const databaseUrl = Deno.env.get("DATABASE_URL");
  const redisUrl = Deno.env.get("REDIS_URL");

  const rabbitUrl = Deno.env.get("RABBITMQ_URL") ??
    "amqp://guest:guest@rabbitmq:5672";
  const queueType = (Deno.env.get("RABBITMQ_QUEUE_TYPE") ??
    "classic") as RabbitMqQueueType;
  const confirmMode = (Deno.env.get("RABBITMQ_CONFIRM_MODE") ??
    "per-message") as RabbitMqConfirmMode;
  const batchConfirmWindowMs = parseIntEnv("RABBITMQ_BATCH_WINDOW_MS", 0);
  const prefetch = parseIntEnv("RABBITMQ_PREFETCH", 24);
  const noAck = Deno.env.get("RABBITMQ_NO_ACK") === "1";
  const appRole = (Deno.env.get("APP_ROLE") ?? "all") as "all" | "worker";
  const replicaId = Deno.env.get("REPLICA_ID") ?? "replica-1";
  const multiReplica = Deno.env.get("MULTI_REPLICA") === "1";

  let persistence: DomainPersistence;
  let pgPool: Pool | undefined;
  let redisClient: Redis | undefined;
  let sagaRuntime: Awaited<ReturnType<typeof createDurableSagaRuntime>>;

  if (storeBackend === "postgres") {
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required when SAGA_STORE=postgres");
    }
    pgPool = new Pool({ connectionString: databaseUrl, max: 25 });
    await ensureS3PostgresSchema(pgPool);
    persistence = createPgPersistence(pgPool);
    const prismaLike = createPgPrismaSagaClient(pgPool);
    sagaRuntime = await createDurableSagaRuntime({
      backend: "prisma",
      prisma: prismaLike,
    });
  } else if (storeBackend === "redis") {
    if (!redisUrl) {
      throw new Error("REDIS_URL is required when SAGA_STORE=redis");
    }
    redisClient = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    persistence = createRedisPersistence(redisClient);
    const redisStore = new RedisSagaTransitionStore(redisClient);
    sagaRuntime = await createDurableSagaRuntime({ store: redisStore });
  } else {
    const slash = kvPath.lastIndexOf("/");
    if (slash > 0) {
      await Deno.mkdir(kvPath.slice(0, slash), { recursive: true });
    }
    Deno.env.set("DENO_KV_PATH", kvPath);
    persistence = await createKvPersistence(kvPath);
    sagaRuntime = await createDurableSagaRuntime({ backend: "kv" });
  }

  await sagaRuntime.runtime.register([chirpPublishSaga]);
  await sagaRuntime.runtime.start();

  const SAGA_TOPIC = "chirp.sagas";
  const REPLY_TOPIC = multiReplica ? `chirp.replies.${replicaId}` : undefined;

  const transport = createRabbitMqSagaTransport({
    url: rabbitUrl,
    queueType,
    delayQueueType: queueType,
    confirmMode,
    batchConfirmWindowMs,
    prefetch,
    noAck,
    maxDeliveries: 5,
  });
  await transport.start();

  const waiters = new Map<
    string,
    {
      resolve: (v: { sagaId: string; chirpId: string; status: string }) => void;
      reject: (e: unknown) => void;
    }
  >();

  let handledSteps = 0;
  let handledWorkflows = 0;
  const inflightSteps = new Map<string, { sagaId: string; step: string }>();

  if (REPLY_TOPIC) {
    await transport.subscribe(REPLY_TOPIC, async (envelope, ack) => {
      const p = envelope.message.payload as {
        sagaId: string;
        chirpId: string;
        status: string;
      };
      const w = waiters.get(p.sagaId);
      if (w) {
        waiters.delete(p.sagaId);
        w.resolve(p);
      }
      await ack.ack();
    });
  }

  await transport.subscribe(SAGA_TOPIC, async (envelope, ack) => {
    const msg = envelope.message;
    const p = msg.payload as StepPayload;
    handledSteps++;
    const inflightKey = `${p.sagaId}:${msg.type}:${envelope.deliveryAttempt}`;
    inflightSteps.set(inflightKey, { sagaId: p.sagaId, step: msg.type });
    try {

    const rtPayload = {
      sagaId: p.sagaId,
      chirpId: p.chirpId,
      failStep3: p.failStep3,
      attempts: envelope.deliveryAttempt,
    };

    if (msg.type === "Step1ReserveQuota") {
      const cur = await persistence.getSaga(p.sagaId);
      if (!cur || !cur.stepsCompleted.includes("reserve_quota")) {
        if (envelope.deliveryAttempt > 1) {
          await persistence.incrementAttempt(p.sagaId);
        }
        await persistence.markStep1ReserveQuota(p.sagaId, p.chirpId);
        await sagaRuntime.runtime.publish({
          type: "SagaStarted",
          idempotencyKey: `${p.sagaId}:rt:started`,
          payload: rtPayload,
        });
        await sagaRuntime.runtime.publish({
          type: "QuotaReserved",
          idempotencyKey: `${p.sagaId}:rt:step1`,
          payload: rtPayload,
        });
      }

      const nextMsg = {
        type: "Step2PersistChirp",
        idempotencyKey: `${p.sagaId}:step2`,
        payload: p,
      };
      if (p.delayMs > 0) {
        await transport.publishDelayed(SAGA_TOPIC, nextMsg, p.delayMs);
      } else {
        await transport.publish(SAGA_TOPIC, nextMsg);
      }
      await ack.ack();
      return;
    }

    if (msg.type === "Step2PersistChirp") {
      if (p.holdBeforeAckMs > 0 && envelope.deliveryAttempt === 1) {
        // Intentional pause before commit+ack for mid-handler crash-recovery verification.
        await delay(p.holdBeforeAckMs);
      }
      const cur = await persistence.getSaga(p.sagaId);
      if (!cur || !cur.stepsCompleted.includes("persist_chirp")) {
        if (envelope.deliveryAttempt > 1) {
          await persistence.incrementAttempt(p.sagaId);
        }
        await persistence.markStep2PersistChirp(p.sagaId, p.chirpId);
        await sagaRuntime.runtime.publish({
          type: "ChirpPersisted",
          idempotencyKey: `${p.sagaId}:rt:step2`,
          payload: rtPayload,
        });
      }
      await transport.publish(SAGA_TOPIC, {
        type: "Step3Finalize",
        idempotencyKey: `${p.sagaId}:step3`,
        payload: p,
      });
      await ack.ack();
      return;
    }

    if (msg.type === "Step3Finalize") {
      const existing = await persistence.getSaga(p.sagaId);
      let finalRecord: SagaRecord | null = existing;

      if (
        !existing ||
        (existing.status !== "completed" && existing.status !== "compensated")
      ) {
        if (envelope.deliveryAttempt > 1) {
          await persistence.incrementAttempt(p.sagaId);
        }
        if (p.failStep3) {
          finalRecord = await persistence.markCompensated(
            p.sagaId,
            p.chirpId,
          );
          await sagaRuntime.runtime.publish({
            type: "AuditFailed",
            idempotencyKey: `${p.sagaId}:rt:fail`,
            payload: rtPayload,
          });
        } else {
          finalRecord = await persistence.markStep3Complete(
            p.sagaId,
            p.chirpId,
          );
          await sagaRuntime.runtime.publish({
            type: "AuditNotified",
            idempotencyKey: `${p.sagaId}:rt:step3`,
            payload: rtPayload,
          });
        }
        handledWorkflows++;
      }

      const doneStatus = finalRecord?.status ??
        (p.failStep3 ? "compensated" : "completed");
      const w = waiters.get(p.sagaId);
      if (w) {
        waiters.delete(p.sagaId);
        w.resolve({
          sagaId: p.sagaId,
          chirpId: p.chirpId,
          status: doneStatus,
        });
      } else if (p.replyTopic) {
        await transport.publish(p.replyTopic, {
          type: "SagaDone",
          payload: {
            sagaId: p.sagaId,
            chirpId: p.chirpId,
            status: doneStatus,
          },
        });
      }
      await ack.ack();
      return;
    }

    // Unknown message type -> dead-letter
    await ack.nack(`unknown_message_type:${msg.type}`);
    } finally {
      inflightSteps.delete(inflightKey);
    }
  });

  const baseRouter = {
    health: () => ({ ok: true }),
  };

  const app = createService(baseRouter, { name: "spike-rabbit-s3", version: "1.0.0" })
    .route("get", "/up", (c) => c.json({ ok: true, role: appRole, replicaId }, 200))
    .route("get", "/worker/stats", (c) =>
      c.json({
        replicaId,
        appRole,
        handledSteps,
        handledWorkflows,
        inflightSagas: [...new Set([...inflightSteps.values()].map((v) => v.sagaId))],
        inflightSteps: Object.fromEntries(
          [...inflightSteps.values()].map((v) => [v.sagaId, v.step]),
        ),
      }, 200)
    )
    .route("post", "/sagas/publish", async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json(
          { code: "VALIDATION_ERROR", message: "Invalid JSON body" },
          400,
        );
      }
      const raw = (body ?? {}) as Record<string, unknown>;
      const chirpId = typeof raw.chirpId === "string" ? raw.chirpId : "";
      if (!chirpId) {
        return c.json(
          { code: "VALIDATION_ERROR", message: "chirpId is required" },
          400,
        );
      }
      const failStep3 = raw.failStep3 === true;
      const delayMs =
        typeof raw.delayMs === "number" && Number.isFinite(raw.delayMs) &&
          raw.delayMs >= 0
          ? Math.floor(raw.delayMs)
          : 0;
      const holdBeforeAckMs = typeof raw.holdBeforeAckMs === "number" &&
          Number.isFinite(raw.holdBeforeAckMs) && raw.holdBeforeAckMs >= 0
        ? Math.floor(raw.holdBeforeAckMs)
        : 0;
      const asyncMode = raw.async === true || delayMs > 0 ||
        holdBeforeAckMs > 0;

      const { record, created } = await persistence.createOrGetInitial({
        chirpId,
        failStep3,
        delayMs,
      });
      if (!created) {
        return c.json(
          {
            sagaId: record.sagaId,
            chirpId: record.chirpId,
            status: record.status,
          },
          record.status === "running" ? 202 : 200,
        );
      }

      const stepPayload: StepPayload = {
        sagaId: record.sagaId,
        chirpId: record.chirpId,
        failStep3,
        delayMs,
        holdBeforeAckMs,
        ...(REPLY_TOPIC ? { replyTopic: REPLY_TOPIC } : {}),
      };

      if (asyncMode) {
        await transport.publish(SAGA_TOPIC, {
          type: "Step1ReserveQuota",
          idempotencyKey: `${record.sagaId}:step1`,
          payload: stepPayload,
        });
        return c.json(
          {
            sagaId: record.sagaId,
            chirpId: record.chirpId,
            status: "running",
          },
          202,
        );
      }

      const waitPromise = new Promise<{
        sagaId: string;
        chirpId: string;
        status: string;
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(record.sagaId);
          reject(new Error(`Saga ${record.sagaId} timed out waiting on worker`));
        }, 14_000);
        waiters.set(record.sagaId, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });

      await transport.publish(SAGA_TOPIC, {
        type: "Step1ReserveQuota",
        idempotencyKey: `${record.sagaId}:step1`,
        payload: stepPayload,
      });

      const done = await waitPromise;
      return c.json(done, 200);
    })
    .route("get", "/sagas/:id", async (c) => {
      const id = c.req.param("id") ?? "";
      const record = await persistence.getSaga(id);
      if (!record) {
        return c.json(
          { code: "NOT_FOUND", message: `Saga ${id} not found` },
          404,
        );
      }
      return c.json(
        {
          sagaId: record.sagaId,
          chirpId: record.chirpId,
          status: record.status,
          stepsCompleted: record.stepsCompleted,
          compensatedSteps: record.compensatedSteps,
          attempts: record.attempts,
        },
        200,
      );
    })
    .route("get", "/stats", async (c) => c.json(await persistence.stats(), 200))
    .onShutdown(async () => {
      await transport.stop("shutdown");
      await sagaRuntime.runtime.stop("shutdown");
      await sagaRuntime.dispose();
      await persistence.close();
    });

  await app.serve({ port, hostname: "0.0.0.0" });
}
