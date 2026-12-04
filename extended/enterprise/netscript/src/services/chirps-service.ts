/**
 * NetScript `chirps-service`: Contract-first REST + oRPC + OpenAPI 3.1 service on
 * PostgreSQL 18 (`@prisma/adapter-pg` + `relationLoadStrategy: 'join'`), Redis sidecar
 * (atomic Lua rolling quota, generation-key read-through cache, SSE pub/sub, global
 * token revocation), `@netscript/service/auth`, `@netscript/database/commands/postgres`
 * durable outbox worker, `@netscript/plugin-sagas-core` Saga workflows, and OTLP traces.
 *
 * @module
 */

import { notFound } from '@netscript/contracts';
import { createSingleflight } from '@netscript/kv/singleflight';
import { createService, type RunningService } from '@netscript/service';
import { createContractAuthorizer } from '@netscript/service/auth';
import { implement, ORPCError } from '@orpc/server';
import {
  createEnterpriseHttpMiddleware,
  createRevocationAwareAuthenticator,
  extractBearerToken,
  type ResponseMetaCarrier,
} from '../auth/security.ts';
import {
  buildCredentialsMap,
  canonicalCreatePayloadHash,
  type EnterpriseEnvConfig,
  sha256Hex,
} from '../config.ts';
import {
  type ChirpDto,
  ChirpsContract,
  type ChirpsPageDto,
  generateEnterpriseOpenApiSpec,
} from '../contracts/enterprise.ts';
import { createEnterprisePrisma } from '../db/client.ts';
import { SchemaTagsDetector } from '../db/tags-support.ts';
import { createRedisCoordinator } from '../redis/client.ts';
import { type ActiveTraceContext, OtlpTraceRecorder } from '../telemetry/otlp.ts';
import { startOutboxWorker } from '../worker/outbox-worker.ts';
import { runPublishWorkflow } from './saga-publish.ts';

const PAGE_SIZE = 50;
const MAX_PAGE = Math.floor(2_147_483_647 / PAGE_SIZE);

interface HandlerContext {
  readonly principal?: {
    readonly subject: string;
    readonly roles: readonly string[];
  };
  readonly idempotencyKey?: string;
  readonly activeTrace?: ActiveTraceContext;
  readonly responseMeta?: ResponseMetaCarrier;
}

function validationError(message: string): never {
  throw new ORPCError('VALIDATION_ERROR', { status: 422, message });
}

function conflictError(message: string): never {
  throw new ORPCError('IDEMPOTENCY_CONFLICT', { status: 409, message });
}

function rateLimitError(message: string): never {
  throw new ORPCError('RATE_LIMITED', { status: 429, message });
}

function parsePositiveId(raw: number | string): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    return null;
  }
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

function parsePageParam(raw?: number | string): number {
  if (raw === undefined || raw === null || raw === '') {
    return 1;
  }
  const n = typeof raw === 'number'
    ? raw
    : (/^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : NaN);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PAGE) {
    validationError('Page must be a positive integer within range.');
  }
  return n;
}

function toChirpDto(
  row: {
    readonly id: number;
    readonly text: string;
    readonly author_id: number;
    readonly created_at: Date;
    readonly updated_at: Date;
    readonly author: { readonly id: number; readonly username: string };
  },
  tags?: string | null,
  includeTags = false,
): ChirpDto {
  return {
    id: row.id,
    text: row.text,
    author_id: row.author_id,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    ...(includeTags ? { tags: tags ?? null } : {}),
    author: {
      id: row.author.id,
      username: row.author.username,
    },
  };
}

export async function startChirpsService(
  cfg: EnterpriseEnvConfig,
): Promise<{ readonly running: RunningService; stop(): Promise<void> }> {
  const replicaId = Deno.env.get('REPLICA_ID') ?? `chirps-${crypto.randomUUID().slice(0, 8)}`;
  const prisma = createEnterprisePrisma(cfg.databaseUrl, cfg.dbMaxConnections);
  const redis = await createRedisCoordinator(cfg.redisUrl);
  const tracer = new OtlpTraceRecorder(cfg.otelEndpoint, cfg.serviceName);
  const tagsDetector = new SchemaTagsDetector();

  // Seed in-memory revocation cache from PG on boot so revocations survive Redis restarts.
  const revokedRows = await prisma.revokedToken.findMany({ select: { token_hash: true } });
  redis.seedRevokedTokens(revokedRows.map((r) => r.token_hash));
  for (const r of revokedRows) {
    await redis.cmd.sadd('chirper:revoked:set', r.token_hash);
  }

  const outboxWorker = startOutboxWorker(prisma, tracer, replicaId);
  const singleflight = Deno.env.get('SINGLEFLIGHT') === '1' ? createSingleflight() : null;
  const openApiSpec = await generateEnterpriseOpenApiSpec();
  const baseImpl = implement(ChirpsContract.v1).$context<HandlerContext>();

  const router = {
    v1: {
      chirps: {
        list: baseImpl.chirps.list.handler(async ({ input, context, errors, path }) => {
          const page = parsePageParam(input?.page);
          const hasTags = await tagsDetector.hasTagsColumn(prisma);
          const schemaTag = hasTags ? 'v2' : 'v1';

          const gen = await redis.getFeedListGeneration();
          const cached = await redis.getCachedFeedPage(page, gen, schemaTag);
          if (cached !== null) {
            if (context.responseMeta) {
              context.responseMeta.headers['X-Cache'] = 'HIT';
            }
            return JSON.parse(cached) as ChirpsPageDto;
          }

          const loadList = async (): Promise<ChirpsPageDto> => {
            const [count, rows] = await Promise.all([
              prisma.chirp.count({ where: { status: 'published' } }),
              prisma.chirp.findMany({
                where: { status: 'published' },
                orderBy: { id: 'desc' },
                skip: (page - 1) * PAGE_SIZE,
                take: PAGE_SIZE,
                relationLoadStrategy: 'join',
                include: { author: true },
              }),
            ]);

            const lastPage = count === 0 ? 1 : Math.ceil(count / PAGE_SIZE);
            if (page > lastPage) {
              notFound({ errors, path, resourceId: page, message: `Chirps page ${page} not found` });
            }

            const tagsMap = hasTags
              ? await tagsDetector.fetchTagsByIds(prisma, rows.map((r) => r.id))
              : new Map<number, string | null>();

            const built: ChirpsPageDto = {
              items: rows.map((row) => toChirpDto(row, tagsMap.get(row.id) ?? null, hasTags)),
              count,
              page,
              next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
              previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
            };

            await redis.setCachedFeedPage(page, gen, schemaTag, JSON.stringify(built));
            return built;
          };

          const payload = singleflight
            ? await singleflight.do(`list:${schemaTag}:${gen}:${page}`, loadList)
            : await loadList();

          if (context.responseMeta) {
            context.responseMeta.headers['X-Cache'] = 'MISS';
          }
          return payload;
        }),

        detail: baseImpl.chirps.detail.handler(async ({ input, context, errors, path }) => {
          const id = parsePositiveId(input.id);
          if (id === null) {
            notFound({ errors, path, message: 'Chirp not found' });
          }

          const hasTags = await tagsDetector.hasTagsColumn(prisma);
          const schemaTag = hasTags ? 'v2' : 'v1';
          const chirpGen = await redis.getChirpGeneration(id);
          const cached = await redis.getCachedChirp(id, chirpGen, schemaTag);
          if (cached !== null) {
            if (context.responseMeta) {
              context.responseMeta.headers['X-Cache'] = 'HIT';
            }
            return JSON.parse(cached) as ChirpDto;
          }

          const loadDetail = async (): Promise<ChirpDto> => {
            const row = await prisma.chirp.findFirst({
              where: { id, status: 'published' },
              relationLoadStrategy: 'join',
              include: { author: true },
            });
            if (!row) {
              notFound({ errors, path, resourceId: id, message: `Chirp ${id} not found` });
            }

            const tagsMap = hasTags
              ? await tagsDetector.fetchTagsByIds(prisma, [id])
              : new Map<number, string | null>();
            const built = toChirpDto(row, tagsMap.get(id) ?? null, hasTags);

            await redis.setCachedChirp(id, chirpGen, schemaTag, JSON.stringify(built));
            return built;
          };

          const dto = singleflight
            ? await singleflight.do(`detail:${schemaTag}:${chirpGen}:${id}`, loadDetail)
            : await loadDetail();

          if (context.responseMeta) {
            context.responseMeta.headers['X-Cache'] = 'MISS';
          }
          return dto;
        }),

        create: baseImpl.chirps.create.handler(async ({ input, context }) => {
          const text = input.text.trim();
          if (text.length < 1 || text.length > 280) {
            validationError('Chirp text must be 1..280 characters');
          }
          const authorId = input.authorId ?? 1;
          const authorExists = await prisma.author.findUnique({
            where: { id: authorId },
            select: { id: true },
          });
          if (!authorExists) {
            validationError(`Author ${authorId} not found`);
          }

          const principalSubject = context.principal?.subject ?? 'anonymous';
          const idempotencyKey = context.idempotencyKey?.trim();
          const reqHash = idempotencyKey
            ? await canonicalCreatePayloadHash({
              text,
              authorId,
              poisonJob: input.poisonJob,
              tags: input.tags,
            })
            : '';

          // Replay/conflict lookup runs BEFORE quota so retries on recorded keys spend 0 tokens.
          if (idempotencyKey) {
            const existing = await prisma.idempotencyRecord.findUnique({
              where: {
                principal_idempotency_key: {
                  principal: principalSubject,
                  idempotency_key: idempotencyKey,
                },
              },
            });
            if (existing) {
              if (existing.request_hash !== reqHash) {
                conflictError('Idempotency-Key reused with different request payload');
              }
              if (context.responseMeta) {
                context.responseMeta.statusOverride = 200;
              }
              return JSON.parse(existing.response_json) as ChirpDto;
            }
          }

          // Quota runs AFTER auth, 422 validation, and recorded idempotency fast-path.
          const { decision: quotaDecision, member: quotaMember } = await redis.consumeQuotaTracked({
            key: principalSubject,
            limit: cfg.quotaMaxRequests,
            windowMs: cfg.quotaWindowMs,
            now: Date.now(),
          });
          if (!quotaDecision.allowed) {
            const retryAfter = Math.max(
              1,
              Math.ceil(((quotaDecision.retryAt ?? quotaDecision.resetAt) - Date.now()) / 1000),
            );
            if (context.responseMeta) {
              context.responseMeta.headers['Retry-After'] = String(retryAfter);
            }
            rateLimitError('Quota exceeded; retry later');
          }

          const trace = context.activeTrace ?? tracer.startChild().context;
          const hasTags = await tagsDetector.hasTagsColumn(prisma, input.tags !== undefined);

          let txResult;
          try {
            txResult = await prisma.$transaction(async (tx) => {
              if (idempotencyKey) {
                // Acquire transaction-scoped advisory lock before checking/inserting idempotency state.
                await tx.$executeRawUnsafe(
                  `SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))`,
                  principalSubject,
                  idempotencyKey,
                );
                const existing = await tx.$queryRawUnsafe<
                  { request_hash: string; response_json: string }[]
                >(
                  `SELECT "request_hash", "response_json"
                   FROM "idempotency_records"
                   WHERE "principal" = $1 AND "idempotency_key" = $2`,
                  principalSubject,
                  idempotencyKey,
                );
                if (existing[0]) {
                  if (existing[0].request_hash !== reqHash) {
                    return { kind: 'conflict' as const };
                  }
                  return {
                    kind: 'replay' as const,
                    dto: JSON.parse(existing[0].response_json) as ChirpDto,
                  };
                }
              }

              const created = await tx.chirp.create({
                data: {
                  text,
                  author_id: authorId,
                  status: 'published',
                },
                include: { author: true },
              });

              if (hasTags && input.tags !== undefined) {
                await tx.$executeRawUnsafe(
                  `UPDATE "chirps" SET "tags" = $2 WHERE "id" = $1`,
                  created.id,
                  input.tags,
                );
              }

              const dto = toChirpDto(
                created,
                hasTags ? (input.tags ?? null) : undefined,
                hasTags,
              );
              const serializedDto = JSON.stringify(dto);

              await tx.$executeRawUnsafe(
                `INSERT INTO "netscript_command_outbox"
                 ("id","execution_id","command_name","command_version","destination","topic","payload_json","dedupe_key","correlation_id","traceparent","tracestate","available_at")
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())`,
                `obx-${crypto.randomUUID()}`,
                `exec-${created.id}`,
                'chirps.create',
                1,
                'audit_log',
                'chirp.created',
                JSON.stringify({ chirpId: created.id, poisonJob: input.poisonJob === true }),
                `chirp:${created.id}`,
                trace.traceId,
                trace.traceparent,
                trace.tracestate ?? null,
              );

              const streamRows = await tx.$queryRawUnsafe<{ seq: bigint }[]>(
                `INSERT INTO "stream_events" ("chirp_id", "event_type", "payload")
                 VALUES ($1, 'chirp.created', $2) RETURNING "seq"`,
                created.id,
                serializedDto,
              );

              if (idempotencyKey) {
                await tx.$executeRawUnsafe(
                  `INSERT INTO "idempotency_records"
                   ("principal","idempotency_key","request_hash","chirp_id","response_json")
                   VALUES ($1,$2,$3,$4,$5)`,
                  principalSubject,
                  idempotencyKey,
                  reqHash,
                  created.id,
                  serializedDto,
                );
              }

              return {
                kind: 'created' as const,
                dto,
                seq: Number(streamRows[0]!.seq),
              };
            });
          } catch (err) {
            await redis.releaseQuotaToken(principalSubject, quotaMember);
            throw err;
          }

          if (txResult.kind === 'conflict') {
            await redis.releaseQuotaToken(principalSubject, quotaMember);
            conflictError('Idempotency-Key reused with different request payload');
          }
          if (txResult.kind === 'replay') {
            await redis.releaseQuotaToken(principalSubject, quotaMember);
            if (context.responseMeta) {
              context.responseMeta.statusOverride = 200;
            }
            return txResult.dto;
          }

          await redis.invalidateChirpAndFeed(txResult.dto.id);
          await redis.publishStreamEvent(txResult.seq);
          outboxWorker.wake();
          return txResult.dto;
        }),

        update: baseImpl.chirps.update.handler(async ({ input, errors, path }) => {
          const id = parsePositiveId(input.id);
          if (id === null) {
            notFound({ errors, path, message: 'Chirp not found' });
          }
          const text = input.text.trim();
          if (text.length < 1 || text.length > 280) {
            validationError('Chirp text must be 1..280 characters');
          }

          const updated = await prisma.chirp.updateMany({
            where: { id, status: 'published' },
            data: { text, updated_at: new Date() },
          });
          if (updated.count === 0) {
            notFound({ errors, path, resourceId: id, message: `Chirp ${id} not found` });
          }

          const row = await prisma.chirp.findFirst({
            where: { id, status: 'published' },
            relationLoadStrategy: 'join',
            include: { author: true },
          });
          if (!row) {
            notFound({ errors, path, resourceId: id, message: `Chirp ${id} not found` });
          }

          const hasTags = await tagsDetector.hasTagsColumn(prisma);
          const tagsMap = hasTags
            ? await tagsDetector.fetchTagsByIds(prisma, [id])
            : new Map<number, string | null>();
          const dto = toChirpDto(row, tagsMap.get(id) ?? null, hasTags);

          await redis.invalidateChirpAndFeed(id);
          return dto;
        }),
      },

      workflows: {
        publish: baseImpl.workflows.publish.handler(async ({ input, context }) => {
          const text = input.text.trim();
          if (text.length < 1 || text.length > 280) {
            validationError('Chirp text must be 1..280 characters');
          }
          const authorId = input.authorId ?? 1;
          const authorExists = await prisma.author.findUnique({
            where: { id: authorId },
            select: { id: true },
          });
          if (!authorExists) {
            validationError(`Author ${authorId} not found`);
          }

          const trace = context.activeTrace ?? tracer.startChild().context;
          const run = await runPublishWorkflow({
            prisma,
            redis,
            onOutboxWake: () => outboxWorker.wake(),
            text,
            authorId,
            failAtStep: input.failAtStep,
            trace,
          });
          if (run.state === 'compensated' && context.responseMeta) {
            context.responseMeta.statusOverride = 200;
          }
          return run;
        }),

        status: baseImpl.workflows.status.handler(async ({ input, errors, path }) => {
          const row = await prisma.workflowRun.findUnique({ where: { id: input.runId } });
          if (!row) {
            notFound({
              errors,
              path,
              resourceId: input.runId,
              message: `Workflow run ${input.runId} not found`,
            });
          }
          return {
            id: row.id,
            state: row.state === 'completed' ? 'completed' : 'compensated',
            chirp_id: row.chirp_id,
            steps: JSON.parse(row.steps_json) as string[],
          };
        }),
      },

      admin: {
        audit: baseImpl.admin.audit.handler(async ({ input, errors, path }) => {
          const chirpId = parsePositiveId(input.chirpId);
          if (chirpId === null) {
            notFound({ errors, path, message: 'Audit record not found' });
          }
          const row = await prisma.auditLog.findUnique({ where: { chirp_id: chirpId } });
          if (!row) {
            notFound({
              errors,
              path,
              resourceId: chirpId,
              message: `Audit record for chirp ${chirpId} not found`,
            });
          }
          return {
            chirp_id: row.chirp_id,
            status: row.status,
            trace_id: row.trace_id,
            attempts: row.attempts,
          };
        }),

        dlq: baseImpl.admin.dlq.handler(async () => {
          const rows = await prisma.deadLetterJob.findMany({
            orderBy: { created_at: 'desc' },
            take: 100,
          });
          return {
            items: rows.map((row) => ({
              id: row.id,
              chirp_id: row.chirp_id,
              attempts: row.attempts,
              last_error: row.last_error,
              payload: JSON.parse(row.payload),
            })),
          };
        }),

        revokeToken: baseImpl.admin.revokeToken.handler(async ({ input }) => {
          const hash = await sha256Hex(input.token.trim());
          await prisma.revokedToken.upsert({
            where: { token_hash: hash },
            create: { token_hash: hash },
            update: { revoked_at: new Date() },
          });
          await redis.markTokenRevoked(hash);
          return { revoked: true };
        }),
      },
    },
  };

  const credentials = buildCredentialsMap(cfg);
  const authenticator = createRevocationAwareAuthenticator(credentials, redis);
  const authorizer = createContractAuthorizer(ChirpsContract, {
    rawRoutes: [
      {
        path: '/api/v1/stream/chirps',
        authentication: 'required',
        authorization: { scopes: ['stream:read'] },
      },
    ],
  });

  const running = await createService(router, { name: cfg.serviceName, version: '2.0.0' })
    .use(createEnterpriseHttpMiddleware(tracer))
    .withAuthn({
      authenticator,
      allowAnonymous: [
        '/up',
        '/health',
        '/health/live',
        '/health/ready',
        '/api/openapi.json',
      ],
    })
    .withAuthz({ authorizer })
    .withContext((c) => ({
      principal: c.get('principal') as HandlerContext['principal'],
      idempotencyKey: c.req.header('idempotency-key'),
      activeTrace: c.get('activeTrace') as ActiveTraceContext | undefined,
      responseMeta: c.get('responseMeta') as ResponseMetaCarrier | undefined,
    }))
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc', traceContext: true })
    .withHealth()
    .route('get', '/up', (c) => c.text('ok', 200))
    .route('get', '/api/openapi.json', (c) => c.json(openApiSpec))
    .route('get', '/api/v1/stream/chirps', async (c) => {
      const token = extractBearerToken(c.req.header('authorization'));
      if (!token) {
        return c.json({ code: 'UNAUTHORIZED', message: 'Missing token' }, 401);
      }
      const tokenHash = await sha256Hex(token);
      if (await redis.isTokenRevoked(tokenHash)) {
        return c.json({ code: 'UNAUTHORIZED', message: 'Token revoked' }, 401);
      }

      const lastEventRaw = c.req.header('last-event-id') ?? c.req.query('after') ?? '0';
      const parsedAfter = Number.parseInt(lastEventRaw, 10);
      let cursor = Number.isFinite(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;

      const sseEncoder = new TextEncoder();
      let closed = false;
      let draining = false;
      let needsDrain = false;
      let unsubStream: (() => void) | null = null;
      let unsubRevoke: (() => void) | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const cleanup = () => {
            if (closed) return;
            closed = true;
            unsubStream?.();
            unsubRevoke?.();
            if (pollTimer !== null) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            try {
              controller.close();
            } catch {
              // Ignore already closed stream.
            }
          };

          c.req.raw.signal.addEventListener('abort', cleanup, { once: true });

          const drain = async () => {
            if (closed) return;
            if (draining) {
              needsDrain = true;
              return;
            }
            draining = true;
            try {
              do {
                needsDrain = false;
                if (closed || await redis.isTokenRevoked(tokenHash)) {
                  cleanup();
                  return;
                }
                const rows = await prisma.$queryRawUnsafe<{ seq: bigint; payload: string }[]>(
                  `SELECT "seq", "payload" FROM "stream_events"
                   WHERE "seq" > $1 AND "txid" < pg_snapshot_xmin(pg_current_snapshot())
                   ORDER BY "seq" ASC LIMIT 500`,
                  cursor,
                );
                for (const row of rows) {
                  if (closed) return;
                  const seqNum = Number(row.seq);
                  if (seqNum <= cursor) continue;
                  const frame = `id: ${seqNum}\nevent: chirp.created\ndata: ${row.payload}\n\n`;
                  controller.enqueue(sseEncoder.encode(frame));
                  cursor = seqNum;
                }
              } while (needsDrain && !closed);
            } catch {
              cleanup();
            } finally {
              draining = false;
            }
          };

          unsubRevoke = redis.subscribeRevocations((revokedHash) => {
            if (revokedHash === tokenHash) {
              cleanup();
            }
          });

          unsubStream = redis.subscribeStreamEvents((seq) => {
            if (!closed && seq > cursor) {
              void drain();
            }
          });

          // Initial replay + fast ~100ms backup drain/revocation safety tick.
          await drain();
          if (!closed) {
            pollTimer = setInterval(() => {
              if (closed) return;
              void (async () => {
                if (await redis.isTokenRevoked(tokenHash)) {
                  cleanup();
                  return;
                }
                await drain();
              })();
            }, 100);
          }
        },
        cancel() {
          closed = true;
          unsubStream?.();
          unsubRevoke?.();
          if (pollTimer !== null) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    })
    .onShutdown(async () => {
      await outboxWorker.stop();
      await tracer.shutdown();
      await redis.close();
      await prisma.$disconnect();
    })
    .serve({
      port: cfg.port,
      hostname: '0.0.0.0',
      exitOnSignal: true,
    });

  return {
    running,
    async stop() {
      await running.stop();
    },
  };
}
