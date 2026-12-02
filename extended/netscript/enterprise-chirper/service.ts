/**
 * Enterprise Chirper v2 service composition.
 *
 * Demonstrates NetScript v0.0.10 enterprise capabilities end-to-end on a single contract:
 *   - RFC 0012 procedure-level authn/authz (`createStaticCredentialAuthenticator` + `createContractAuthorizer`)
 *   - Strict Zod 4 validation + typed 422 `VALIDATION_ERROR` & 404 `NOT_FOUND` (`@netscript/contracts`)
 *   - RFC 0008 `withProcedureRateLimit` + `createKvRateLimitStore` GCRA rolling quotas (`429` + `Retry-After`)
 *   - Idempotent write via `Idempotency-Key` persisted in Deno KV
 *   - Durable async mention/audit post-processing via `@netscript/queue` + retry + DLQ
 *   - Reactive `@netscript/kv` `watch()` -> RFC 0009 authorizing SSE `withStreamProxy`
 *   - OpenAPI 3.1 + Scalar Docs + oRPC + HTTP SDK + RFC 0011 in-process SDK + W3C `traceparent`
 *
 * @module
 */

import { notFound, validationFailed } from '@netscript/contracts';
import { DenoKvAdapter } from '@netscript/kv';
import { bindStreamProxy } from '@netscript/plugin-streams-core/proxy';
import {
  createServiceClient,
  type ServiceClient,
} from '@netscript/sdk/client';
import { createInProcessServiceClient } from '@netscript/sdk/in-process';
import {
  createService,
  type RunningService,
  type StartedService,
} from '@netscript/service';
import {
  createContractAuthorizer,
  createStaticCredentialAuthenticator,
  type Principal,
  type StaticCredentialPrincipal,
} from '@netscript/service/auth';
import {
  createKvRateLimitStore,
  createMemoryRateLimitStore,
  type RateLimitDecision,
  type RateLimitRequest,
  type RateLimitStore,
} from '@netscript/service/rate-limit';
import { implement } from '@orpc/server';
import {
  buildChirpPage,
  CHIRPER_PAGE_SIZE,
  serializeChirp,
} from '../../../netscript-deno/services/chirps/src/domain/chirps.ts';
import { KvStreamHub } from '../shared/stream-upstream.ts';
import {
  type EnterpriseAuditWorker,
  extractMentions,
  startEnterpriseAuditWorker,
} from './audit-queue.ts';
import {
  CreateChirpDomainSchema,
  type CreateChirpResult,
  enterpriseBearerContribution,
  EnterpriseChirpsContractV2,
  EnterpriseChirpsServiceContract,
  enterpriseIdempotencyContribution,
  EnterpriseLiveStreamEndpoint,
} from './contract.ts';
import { EnterpriseChirpsStore } from './store.ts';

/** Context injected into Enterprise Chirper v2 handlers. */
export interface EnterpriseHandlerContext {
  readonly principal?: Principal;
  readonly traceHeaders?: Readonly<Record<string, string>>;
  readonly idempotencyKey?: string;
  readonly rawTraceparent?: string;
}

/** Quota configuration for RFC 0008 `withProcedureRateLimit` GCRA enforcement. */
export interface EnterpriseRateLimitConfig {
  /** Default procedure quota limit per window (applied to read & general procedures). */
  readonly procedureLimit: number;
  /** Per-principal write quota limit per window (applied to `v1.chirps.create`). */
  readonly writeLimit: number;
  /** GCRA burst allowance for `v1.chirps.create`. */
  readonly writeBurst?: number;
  /** Optional subject-specific overrides (e.g., tight quota for quota-rejection traffic). */
  readonly writeLimitBySubject?: Readonly<Record<string, number>>;
  /** Rolling window duration in milliseconds. */
  readonly windowMs: number;
}

/** Configuration options for booting Enterprise Chirper v2. */
export interface EnterpriseChirperOptions {
  /** Optional custom credential table; defaults to fixture tokens. */
  readonly credentials?: Readonly<Record<string, StaticCredentialPrincipal>>;
  /** Quota bounds; defaults permit read-heavy loads while bounding per-principal writes. */
  readonly rateLimit?: Partial<EnterpriseRateLimitConfig>;
  /** Maximum HTTP request body bytes enforced by `withBodyLimit`. */
  readonly maxBodyBytes?: number;
  /** Retry attempts before routing poison audit jobs to DLQ. */
  readonly queueRetryAttempts?: number;
  /** Retry delay (ms) for `@netscript/queue`. */
  readonly queueRetryDelayMs?: number;
  /** Optional existing Deno KV sqlite path (a temporary file is created if omitted). */
  readonly kvPath?: string;
  /** Optional separate Deno KV sqlite path for the @netscript/queue connection. */
  readonly queueKvPath?: string;
}

/** Typed SDK clients bound to both transport modes (`inProcess` and `http`). */
export type EnterpriseChirpsSdkClient = ServiceClient<
  typeof EnterpriseChirpsContractV2,
  {
    readonly bearerToken?: string;
    readonly idempotencyKey?: string;
    readonly signal?: AbortSignal;
    readonly traceHeaders?: { traceparent?: string; tracestate?: string } | null;
  }
>;

/** Running Enterprise Chirper v2 instance with BFF in-process handle, HTTP server, and teardown. */
export interface EnterpriseChirperInstance {
  readonly baseUrl: string;
  readonly started: StartedService;
  readonly running: RunningService;
  readonly kv: DenoKvAdapter;
  readonly store: EnterpriseChirpsStore;
  readonly hub: KvStreamHub;
  readonly auditWorker: EnterpriseAuditWorker;
  readonly inProcessClient: EnterpriseChirpsSdkClient;
  readonly httpClient: EnterpriseChirpsSdkClient;
  readonly revokedSubjects: Set<string>;
  stop(): Promise<void>;
}

function buildDefaultEnterpriseCredentials(): Readonly<
  Record<string, StaticCredentialPrincipal>
> {
  const creds: Record<string, StaticCredentialPrincipal> = {
    'writer-token': {
      subject: 'user:writer-1',
      scopes: ['chirps:read', 'chirps:write'],
      roles: ['author'],
    },
    'quota-token': {
      subject: 'user:quota-tester',
      scopes: ['chirps:read', 'chirps:write'],
      roles: ['author'],
    },
    'reader-token': {
      subject: 'user:reader-1',
      scopes: ['chirps:read'],
      roles: ['reader'],
    },
    'limited-token': {
      subject: 'user:limited',
      scopes: ['profile:read'],
      roles: ['guest'],
    },
  };
  for (let idx = 2; idx <= 32; idx++) {
    creds[`writer-${idx}-token`] = {
      subject: `user:writer-${idx}`,
      scopes: ['chirps:read', 'chirps:write'],
      roles: ['author'],
    };
  }
  return creds;
}

/** Default static bearer tokens for tests and E4 mixed workload benchmarking. */
export const DEFAULT_ENTERPRISE_CREDENTIALS: Readonly<
  Record<string, StaticCredentialPrincipal>
> = buildDefaultEnterpriseCredentials();

function generateTraceparent(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `00-${hex.slice(0, 32)}-${hex.slice(32, 48)}-01`;
}

/**
 * Scope a single `RateLimitStore` across default procedure calls vs strict write quota calls,
 * keeping both paths inside `@netscript/service`'s `withProcedureRateLimit` pipeline.
 */
function createScopedKvRateLimitStore(options: {
  readonly defaultStore: RateLimitStore;
  readonly writeStore: RateLimitStore;
  readonly strictWriteStores: ReadonlyMap<string, { readonly store: RateLimitStore; readonly limit: number }>;
  readonly writeLimit: number;
  readonly windowMs: number;
}): RateLimitStore {
  return {
    validate(config): void {
      options.defaultStore.validate?.(config);
      options.writeStore.validate?.({
        limit: options.writeLimit,
        windowMs: options.windowMs,
      });
      for (const entry of options.strictWriteStores.values()) {
        entry.store.validate?.({
          limit: entry.limit,
          windowMs: options.windowMs,
        });
      }
    },
    consume(request: RateLimitRequest): Promise<RateLimitDecision> {
      if (request.key.startsWith('v1.chirps.create:')) {
        const subject = request.key.slice('v1.chirps.create:'.length);
        const override = options.strictWriteStores.get(subject);
        if (override) {
          return override.store.consume({
            key: request.key,
            limit: override.limit,
            windowMs: options.windowMs,
            now: request.now,
          });
        }
        return options.writeStore.consume({
          key: request.key,
          limit: options.writeLimit,
          windowMs: options.windowMs,
          now: request.now,
        });
      }
      return options.defaultStore.consume(request);
    },
  };
}

/** Boot an Enterprise Chirper v2 instance exposing HTTP and RFC 0011 in-process endpoints. */
export async function startEnterpriseChirper(
  options: EnterpriseChirperOptions = {},
): Promise<EnterpriseChirperInstance> {
  const ownsKvFile = !options.kvPath;
  const ownsQueueKvFile = !options.queueKvPath;
  const kvPath = options.kvPath ??
    await Deno.makeTempFile({ prefix: 'ns-enterprise-kv-', suffix: '.sqlite' });
  const queueKvPath = options.queueKvPath ??
    await Deno.makeTempFile({ prefix: 'ns-enterprise-q-', suffix: '.sqlite' });
  const kv = new DenoKvAdapter(undefined, kvPath);
  const store = new EnterpriseChirpsStore();
  const hub = new KvStreamHub(kv);
  const revokedSubjects = new Set<string>();
  let nextBroadcastSeq = 1;

  await hub.start();

  const auditWorker = await startEnterpriseAuditWorker({
    kv,
    queueKvPath,
    retryAttempts: options.queueRetryAttempts ?? 2,
    retryDelayMs: options.queueRetryDelayMs ?? 15,
  });

  const rateConfig: EnterpriseRateLimitConfig = {
    procedureLimit: options.rateLimit?.procedureLimit ?? 100_000,
    writeLimit: options.rateLimit?.writeLimit ?? 1_000,
    writeBurst: options.rateLimit?.writeBurst ?? options.rateLimit?.writeLimit ?? 1_000,
    writeLimitBySubject: options.rateLimit?.writeLimitBySubject,
    windowMs: options.rateLimit?.windowMs ?? 60_000,
  };

  // Use memory GCRA for read/general edge quotas to avoid hot-key SQLite CAS contention on anonymous
  // readers, while enforcing durable Deno KV CAS GCRA for authenticated write quotas (`v1.chirps.create`).
  const defaultProcStore = createMemoryRateLimitStore({
    policy: { kind: 'gcra', burst: rateConfig.procedureLimit },
  });
  const writeProcStore = createKvRateLimitStore(kv, {
    prefix: ['chirper', 'rl', 'write'],
    maxAttempts: 32,
    policy: { kind: 'gcra', burst: rateConfig.writeBurst },
  });
  const strictWriteStores = new Map<
    string,
    { readonly store: RateLimitStore; readonly limit: number }
  >();
  for (const [subject, limit] of Object.entries(rateConfig.writeLimitBySubject ?? {})) {
    strictWriteStores.set(subject, {
      limit,
      store: createKvRateLimitStore(kv, {
        prefix: ['chirper', 'rl', 'subject', subject],
        policy: { kind: 'gcra', burst: limit },
      }),
    });
  }
  const scopedStore = createScopedKvRateLimitStore({
    defaultStore: defaultProcStore,
    writeStore: writeProcStore,
    strictWriteStores,
    writeLimit: rateConfig.writeLimit,
    windowMs: rateConfig.windowMs,
  });

  const baseImplementer = implement(EnterpriseChirpsContractV2)
    .$context<EnterpriseHandlerContext>();

  const chirpsRouter = {
    list: baseImplementer.list.handler(async ({ input, errors }) => {
      const page = input?.page ?? 1;
      const { total, rows } = await store.findPage(page, CHIRPER_PAGE_SIZE);
      const envelope = buildChirpPage(total, page, rows, CHIRPER_PAGE_SIZE);
      if (!envelope) {
        notFound({
          errors,
          path: ['v1', 'chirps', 'list'],
          resourceId: `page:${page}`,
          message: `Chirps page ${page} not found`,
        });
      }
      return envelope;
    }),

    detail: baseImplementer.detail.handler(async ({ input, errors }) => {
      const row = await store.findById(input.id);
      if (!row) {
        notFound({
          errors,
          path: ['v1', 'chirps', 'detail'],
          resourceId: input.id,
          message: `Chirp ${input.id} not found`,
        });
      }
      return serializeChirp(row);
    }),

    create: baseImplementer.create.handler(async ({ input, context, errors }) => {
      const validated = CreateChirpDomainSchema.safeParse(input);
      if (!validated.success) {
        const flat = validated.error.flatten();
        const fieldErrors: Record<string, string[]> = {};
        for (const [field, messages] of Object.entries(flat.fieldErrors)) {
          if (messages && messages.length > 0) {
            fieldErrors[field] = [...messages];
          }
        }
        validationFailed({
          errors,
          message: 'Chirp creation failed validation',
          fieldErrors,
          formErrors: flat.formErrors,
        });
      }

      const author = store.findAuthorById(validated.data.author_id);
      if (!author) {
        validationFailed({
          errors,
          message: `Author ${validated.data.author_id} does not exist`,
          fieldErrors: { author_id: [`Author ${validated.data.author_id} does not exist`] },
        });
      }

      const principalSubject = context.principal?.subject ?? 'anonymous';
      const traceparent = context.traceHeaders?.traceparent ??
        context.rawTraceparent ??
        generateTraceparent();

      if (context.idempotencyKey) {
        const idemKey = ['chirper', 'idem', principalSubject, context.idempotencyKey];
        const existingEntry = await kv.get<{
          readonly text: string;
          readonly author_id: number;
          readonly response: CreateChirpResult;
        }>(idemKey);
        const existing = existingEntry?.value;

        if (existing) {
          if (
            existing.text !== validated.data.text ||
            existing.author_id !== validated.data.author_id
          ) {
            validationFailed({
              errors,
              message: 'Idempotency-Key reused with different payload',
              fieldErrors: { idempotencyKey: ['Payload does not match initial request'] },
            });
          }
          return {
            ...existing.response,
            created: false,
            idempotentReplay: true,
            traceparent,
          };
        }
      }

      const createdRow = store.create({
        text: validated.data.text,
        authorId: validated.data.author_id,
      });
      const chirp = serializeChirp(createdRow);
      const mentions = extractMentions(chirp.text);
      const auditJobId = crypto.randomUUID();

      const result: CreateChirpResult = {
        chirp,
        created: true,
        idempotentReplay: false,
        mentions,
        auditJobId,
        traceparent,
      };

      if (context.idempotencyKey) {
        await kv.set(
          ['chirper', 'idem', principalSubject, context.idempotencyKey],
          {
            text: validated.data.text,
            author_id: validated.data.author_id,
            response: result,
          },
          { expireIn: 300_000 },
        );
      }

      await auditWorker.enqueue({
        jobId: auditJobId,
        chirpId: chirp.id,
        authorId: chirp.author_id,
        text: chirp.text,
        principal: principalSubject,
        traceparent,
        simulatePoison: validated.data.simulatePoison,
      });

      await hub.publish({
        seq: nextBroadcastSeq++,
        publishedAtMs: Date.now(),
        chirpId: chirp.id,
        text: chirp.text,
        authorId: chirp.author_id,
        username: chirp.author.username,
        traceparent,
      });

      return result;
    }),

    mentions: baseImplementer.mentions.handler(async ({ input }) => {
      const limit = input?.limit ?? 50;
      const items = auditWorker.listRecords(limit);
      const stats = await auditWorker.stats();
      return {
        count: items.length,
        processedTotal: stats.processedTotal,
        retriedTotal: stats.retriedTotal,
        deadLetterDepth: stats.deadLetterDepth,
        items,
      };
    }),
  };

  const serviceRouter = {
    v1: {
      chirps: chirpsRouter,
    },
  };

  const authenticator = createStaticCredentialAuthenticator({
    credentials: options.credentials ?? DEFAULT_ENTERPRISE_CREDENTIALS,
  });

  const authorizer = createContractAuthorizer(EnterpriseChirpsServiceContract, {});

  const streamMount = bindStreamProxy(EnterpriseLiveStreamEndpoint, {
    baseUrl: 'http://streams.internal',
    upstreamAuth: () => ({ authorization: 'Bearer internal-upstream' }),
    fetch: hub.createUpstreamFetch(),
    recheckEveryMs: null,
    maxActiveReaders: 2_000,
    authorize: ({ principal, params }) => {
      if (!principal) {
        return { allow: false, status: 401, reason: 'missing_principal' };
      }
      if (revokedSubjects.has(principal.subject)) {
        return { allow: false, status: 403, reason: 'session_revoked' };
      }
      return {
        allow: true,
        grant: {
          subject: principal.subject,
          channel: params.channel,
        },
      };
    },
    recheck: ({ grant }) => {
      if (revokedSubjects.has(grant.subject)) {
        return { allow: false, reason: 'session_revoked' };
      }
      return { allow: true };
    },
    resolvePath: ({ params }) => `/streams/chirps/${encodeURIComponent(params.channel)}`,
  });

  const configureBuilder = () =>
    createService(serviceRouter, { name: 'chirper-enterprise', version: '2.0.0' })
      .withAuthn({
        authenticator,
        allowAnonymous: [
          '/up',
          '/health',
          '/health/live',
          '/health/ready',
          '/api/openapi.json',
          '/api/docs',
          '/api/docs/scalar.js',
        ],
      })
      .withAuthz({ authorizer })
      .withBodyLimit({ maxBytes: options.maxBodyBytes ?? 64 * 1024 })
      .withProcedureRateLimit({
        limit: rateConfig.procedureLimit,
        windowMs: rateConfig.windowMs,
        store: scopedStore,
        key: ({ procedurePath, principal, clientAddress }) =>
          `${procedurePath.join('.')}:${principal?.subject ?? clientAddress ?? 'public'}`,
      })
      .withContext((c) => ({
        idempotencyKey: c.req.header('idempotency-key'),
        rawTraceparent: c.req.header('traceparent'),
      }))
      .withOpenAPI({
        title: 'Enterprise Chirper v2 API',
        description:
          'Contract-first Chirper v2 service with RFC 0012 auth, RFC 0008 GCRA quotas, queues, and SSE streams.',
      })
      .withDocs()
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc', traceContext: true })
      .withStreamProxy(streamMount)
      .withHealth()
      .route('get', '/up', (c) => c.text('ok', 200));

  const started = await configureBuilder().start();
  const running = await configureBuilder().serve({
    port: 0,
    hostname: '127.0.0.1',
    exitOnSignal: false,
  });

  const baseUrl = `http://127.0.0.1:${running.addr.port}`;

  const inProcessClient: EnterpriseChirpsSdkClient = createInProcessServiceClient({
    contract: EnterpriseChirpsContractV2,
    serviceName: 'chirper-enterprise',
    routerName: 'chirps',
    app: started.app,
    contributions: [enterpriseBearerContribution, enterpriseIdempotencyContribution],
  });

  const httpClient: EnterpriseChirpsSdkClient = createServiceClient({
    contract: EnterpriseChirpsContractV2,
    serviceName: 'chirper-enterprise',
    routerName: 'chirps',
    resolveServiceUrl: () => baseUrl,
    contributions: [enterpriseBearerContribution, enterpriseIdempotencyContribution],
  });

  return {
    baseUrl,
    started,
    running,
    kv,
    store,
    hub,
    auditWorker,
    inProcessClient,
    httpClient,
    revokedSubjects,
    async stop(): Promise<void> {
      await running.stop().catch(() => {});
      await started.stop().catch(() => {});
      await auditWorker.stop().catch(() => {});
      await hub.stop().catch(() => {});
      await kv.close().catch(() => {});
      if (ownsKvFile) {
        await Deno.remove(kvPath).catch(() => {});
      }
      if (ownsQueueKvFile) {
        await Deno.remove(queueKvPath).catch(() => {});
      }
    },
  };
}
