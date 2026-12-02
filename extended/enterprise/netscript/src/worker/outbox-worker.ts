/**
 * Durable PostgreSQL 18 outbox worker powered by `@netscript/database/commands/postgres`
 * (`FOR UPDATE SKIP LOCKED` + `1.5s` lease reclaim for `kill -9` safety), idempotent
 * `audit_log` settlement, retries >= 3 -> `dead_letter_jobs`, and linked OTLP trace spans.
 *
 * @module
 */

import {
  type ClaimedCommandOutboxRow,
  createPostgresCommandOutboxRelayStore,
  type PostgresCommandClient,
} from '@netscript/database/commands/postgres';
import type { TransactionClientPort } from '@netscript/database/commands';
import type { EnterprisePrismaClient } from '../db/client.ts';
import type { OtlpTraceRecorder } from '../telemetry/otlp.ts';

const ROOT_CLIENT_METHODS = new Set([
  '$transaction',
  '$connect',
  '$disconnect',
  '$on',
  '$use',
  '$extends',
]);

/**
 * Wraps Prisma 7 interactive `$transaction` clients so root-only properties are hidden from
 * `@netscript/database/commands/postgres`'s strict transaction-client guard.
 */
function createCommandTransactionClient(
  prisma: EnterprisePrismaClient,
): TransactionClientPort<PostgresCommandClient> {
  return {
    $transaction(work, options) {
      const isolationLevel = options?.isolationLevel === 'Snapshot'
        ? undefined
        : options?.isolationLevel;
      return prisma.$transaction(
        (tx) => {
          const masked = new Proxy(tx as unknown as PostgresCommandClient, {
            get(target, key, receiver) {
              if (typeof key === 'string' && ROOT_CLIENT_METHODS.has(key)) {
                return undefined;
              }
              return Reflect.get(target, key, receiver);
            },
            has(target, key) {
              if (typeof key === 'string' && ROOT_CLIENT_METHODS.has(key)) {
                return false;
              }
              return Reflect.has(target, key);
            },
          });
          return work(masked);
        },
        {
          timeout: options?.timeout,
          maxWait: options?.maxWait,
          ...(isolationLevel ? { isolationLevel } : {}),
        },
      );
    },
  };
}

interface ChirpOutboxPayload {
  readonly chirpId: number;
  readonly poisonJob?: boolean;
}

const CLAIM_LIMIT = 32;
const LEASE_MS = 1_500;
const IDLE_POLL_MS = 35;
const POISON_MAX_ATTEMPTS = 3;
const POISON_RETRY_DELAY_MS = 25;

export interface OutboxWorkerHandle {
  wake(): void;
  stop(): Promise<void>;
}

export function startOutboxWorker(
  prisma: EnterprisePrismaClient,
  tracer: OtlpTraceRecorder,
  replicaId: string,
): OutboxWorkerHandle {
  const relayStore = createPostgresCommandOutboxRelayStore(
    createCommandTransactionClient(prisma),
    { transactionTimeoutMs: 5_000 },
  );

  let stopped = false;
  let wakeResolve: (() => void) | null = null;
  const abortController = new AbortController();

  const waitWakeOrPoll = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        if (wakeResolve === done) wakeResolve = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      Deno.unrefTimer(timer);
      wakeResolve = done;
    });

  const processRow = async (row: ClaimedCommandOutboxRow): Promise<void> => {
    const payload = JSON.parse(row.payloadJson) as ChirpOutboxPayload;
    const chirpId = payload.chirpId;
    const isPoison = payload.poisonJob === true;
    const traceId = row.correlationId;

    if (isPoison) {
      const spanInfo = tracer.startChild({
        traceparent: row.traceparent,
        tracestate: row.tracestate,
      });
      const errMsg = `Simulated poisonJob failure (attempt ${row.attemptCount})`;
      tracer.recordSpan({
        context: spanInfo.context,
        parentSpanId: spanInfo.parentSpanId,
        name: 'outbox.process',
        kind: 5,
        startNs: spanInfo.startNs,
        attributes: {
          'chirper.chirp_id': chirpId,
          'messaging.operation': 'process',
          'outbox.attempt': row.attemptCount,
          'outbox.poison': true,
        },
        errorMessage: errMsg,
      });

      if (row.attemptCount < POISON_MAX_ATTEMPTS) {
        await relayStore.release({
          id: row.id,
          claimToken: row.claimToken,
          now: new Date(),
          failure: 'unavailable',
          disposition: 'retry',
          retryAt: new Date(Date.now() + POISON_RETRY_DELAY_MS),
        });
        return;
      }

      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "dead_letter_jobs" ("id", "chirp_id", "attempts", "last_error", "payload", "status")
           VALUES ($1, $2, $3, $4, $5, 'dead_letter')
           ON CONFLICT ("id") DO UPDATE SET
             "attempts" = EXCLUDED."attempts",
             "last_error" = EXCLUDED."last_error"`,
          row.id,
          chirpId,
          row.attemptCount,
          errMsg,
          row.payloadJson,
        );
        await tx.$executeRawUnsafe(
          `UPDATE "netscript_command_outbox"
           SET "terminal_at" = NOW(), "last_failure" = $3, "claim_token" = NULL, "claim_until" = NULL
           WHERE "id" = $1 AND "claim_token" = $2`,
          row.id,
          row.claimToken,
          'terminal',
        );
      });
      return;
    }

    await tracer.withSpan(
      {
        name: 'outbox.process',
        kind: 5,
        parent: {
          traceparent: row.traceparent,
          tracestate: row.tracestate,
        },
        attributes: {
          'chirper.chirp_id': chirpId,
          'messaging.operation': 'process',
          'outbox.attempt': row.attemptCount,
          'chirper.replica': replicaId,
        },
      },
      async () => {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            `INSERT INTO "audit_log" ("chirp_id", "status", "trace_id", "attempts")
             VALUES ($1, 'processed', $2, $3)
             ON CONFLICT ("chirp_id") DO NOTHING`,
            chirpId,
            traceId,
            row.attemptCount,
          );
          await tx.$executeRawUnsafe(
            `UPDATE "netscript_command_outbox"
             SET "published_at" = NOW(), "claim_token" = NULL, "claim_until" = NULL
             WHERE "id" = $1 AND "claim_token" = $2 AND "published_at" IS NULL AND "terminal_at" IS NULL`,
            row.id,
            row.claimToken,
          );
        });
      },
    );
  };

  const loop = (async () => {
    while (!stopped) {
      try {
        const claimed = await relayStore.claim(
          {
            limit: CLAIM_LIMIT,
            leaseMs: LEASE_MS,
            now: new Date(),
            claimToken: `${replicaId}:${crypto.randomUUID()}`,
          },
          abortController.signal,
        );
        if (claimed.length === 0) {
          await waitWakeOrPoll(IDLE_POLL_MS);
          continue;
        }
        await Promise.all(claimed.map((row) => processRow(row)));
      } catch (err) {
        if (stopped || (err instanceof Error && err.name === 'AbortError')) {
          break;
        }
        console.error('[outbox-worker] loop error:', err);
        await waitWakeOrPoll(50);
      }
    }
  })();

  return {
    wake() {
      wakeResolve?.();
    },
    async stop() {
      stopped = true;
      wakeResolve?.();
      abortController.abort();
      await loop.catch(() => {});
    },
  };
}
