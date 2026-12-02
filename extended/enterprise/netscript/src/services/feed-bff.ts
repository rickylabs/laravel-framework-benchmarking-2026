/**
 * NetScript `feed-bff` service (`serve-bff`):
 *   - Independent service container behind Nginx edge (`/api/v1/feed*`)
 *   - Enforces `@netscript/service/auth` + Redis-backed global token revocation
 *   - Invokes `chirps-service` over HTTP (`CHIRPS_SERVICE_URL`), never querying Postgres directly
 *   - Propagates W3C `traceparent`, `Authorization`, `Idempotency-Key`, and `Retry-After`
 *   - Exports OTLP HTTP/JSON spans tagged `service.name: "feed-bff"` and sets `X-Served-By: feed-bff`.
 *
 * @module
 */

import { createService, type RunningService } from '@netscript/service';
import { createContractAuthorizer } from '@netscript/service/auth';
import { implement, ORPCError } from '@orpc/server';
import {
  createEnterpriseHttpMiddleware,
  createRevocationAwareAuthenticator,
  type ResponseMetaCarrier,
} from '../auth/security.ts';
import { buildCredentialsMap, type EnterpriseEnvConfig } from '../config.ts';
import {
  type ChirpDto,
  type ChirpsPageDto,
  FeedContract,
  type FeedPageDto,
} from '../contracts/enterprise.ts';
import { createRedisCoordinator } from '../redis/client.ts';
import { type ActiveTraceContext, OtlpTraceRecorder } from '../telemetry/otlp.ts';

interface BffContext {
  readonly authHeader?: string;
  readonly idempotencyKey?: string;
  readonly activeTrace?: ActiveTraceContext;
  readonly responseMeta?: ResponseMetaCarrier;
}

function parsePageParam(raw?: number | string): number {
  if (raw === undefined || raw === null || raw === '') {
    return 1;
  }
  const n = typeof raw === 'number'
    ? raw
    : (/^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : NaN);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ORPCError('VALIDATION_ERROR', {
      status: 422,
      message: 'Page must be a positive integer.',
    });
  }
  return n;
}

function forwardOrpcError(status: number, body: Record<string, unknown>): never {
  const code = typeof body.code === 'string'
    ? body.code
    : status === 401
    ? 'UNAUTHORIZED'
    : status === 403
    ? 'FORBIDDEN'
    : status === 404
    ? 'NOT_FOUND'
    : status === 409
    ? 'IDEMPOTENCY_CONFLICT'
    : status === 429
    ? 'RATE_LIMITED'
    : 'VALIDATION_ERROR';
  const message = typeof body.message === 'string' ? body.message : `Upstream status ${status}`;
  throw new ORPCError(code, { status, message });
}

export async function startFeedBffService(
  cfg: EnterpriseEnvConfig,
): Promise<{ readonly running: RunningService; stop(): Promise<void> }> {
  const redis = await createRedisCoordinator(cfg.redisUrl);
  const tracer = new OtlpTraceRecorder(cfg.otelEndpoint, cfg.serviceName);
  const baseImpl = implement(FeedContract.v1).$context<BffContext>();

  const router = {
    v1: {
      feed: {
        list: baseImpl.feed.list.handler(async ({ input, context }) => {
          const page = parsePageParam(input?.page);
          const trace = context.activeTrace ?? tracer.startChild().context;
          if (context.responseMeta) {
            context.responseMeta.headers['X-Served-By'] = 'feed-bff';
          }

          const headers: Record<string, string> = {
            'accept': 'application/json',
            'traceparent': trace.traceparent,
          };
          if (trace.tracestate) headers['tracestate'] = trace.tracestate;
          if (context.authHeader) headers['authorization'] = context.authHeader;

          const resp = await fetch(
            `${cfg.chirpsServiceUrl}/api/v1/chirps?page=${page}`,
            { headers },
          );
          const json = await resp.json().catch(() => ({})) as Record<string, unknown>;
          if (!resp.ok) {
            forwardOrpcError(resp.status, json);
          }

          const upstream = json as unknown as ChirpsPageDto;
          return {
            items: upstream.items,
            count: upstream.count,
            page: upstream.page,
            next: upstream.next ? `/api/v1/feed?page=${upstream.page + 1}` : null,
            previous: upstream.previous ? `/api/v1/feed?page=${upstream.page - 1}` : null,
            source: 'bff',
          } satisfies FeedPageDto;
        }),

        create: baseImpl.feed.create.handler(async ({ input, context }) => {
          const trace = context.activeTrace ?? tracer.startChild().context;
          if (context.responseMeta) {
            context.responseMeta.headers['X-Served-By'] = 'feed-bff';
          }

          const headers: Record<string, string> = {
            'content-type': 'application/json',
            'accept': 'application/json',
            'traceparent': trace.traceparent,
          };
          if (trace.tracestate) headers['tracestate'] = trace.tracestate;
          if (context.authHeader) headers['authorization'] = context.authHeader;
          if (context.idempotencyKey) headers['idempotency-key'] = context.idempotencyKey;

          const resp = await fetch(`${cfg.chirpsServiceUrl}/api/v1/chirps`, {
            method: 'POST',
            headers,
            body: JSON.stringify(input),
          });
          const retryAfter = resp.headers.get('retry-after');
          if (retryAfter && context.responseMeta) {
            context.responseMeta.headers['Retry-After'] = retryAfter;
          }

          const json = await resp.json().catch(() => ({})) as Record<string, unknown>;
          if (!resp.ok) {
            forwardOrpcError(resp.status, json);
          }
          if (resp.status === 200 && context.responseMeta) {
            context.responseMeta.statusOverride = 200;
          }
          return json as unknown as ChirpDto;
        }),
      },
    },
  };

  const credentials = buildCredentialsMap(cfg);
  const authenticator = createRevocationAwareAuthenticator(credentials, redis);
  const authorizer = createContractAuthorizer(FeedContract, {});

  const running = await createService(router, { name: cfg.serviceName, version: '2.0.0' })
    .use(createEnterpriseHttpMiddleware(tracer))
    .withAuthn({
      authenticator,
      allowAnonymous: ['/up', '/health', '/health/live', '/health/ready'],
    })
    .withAuthz({ authorizer })
    .withContext((c) => ({
      authHeader: c.req.header('authorization'),
      idempotencyKey: c.req.header('idempotency-key'),
      activeTrace: c.get('activeTrace') as ActiveTraceContext | undefined,
      responseMeta: c.get('responseMeta') as ResponseMetaCarrier | undefined,
    }))
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc', traceContext: true })
    .withHealth()
    .route('get', '/up', (c) => c.text('ok', 200))
    .onShutdown(async () => {
      await tracer.shutdown();
      await redis.close();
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
