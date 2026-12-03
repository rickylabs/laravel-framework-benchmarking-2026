import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/client';
import { OpenAPIGenerator, getOpenAPIMeta } from '@orpc/openapi';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { OpenAPIReferenceHandlerPlugin } from '@orpc/openapi/plugins';
import { implement } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import {
  CORSHandlerPlugin,
  GetMethodCsrfProtectionHandlerPlugin,
  ResponseHeadersHandlerPlugin,
} from '@orpc/server/plugins';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import {
  BenchAuthEngine,
  type BenchPrincipal,
  extractBearerToken,
  GcraRateLimiter,
  importHs256Key,
  parseQueryTokenFromUrl,
  signHs256Jwt,
} from '../shared/auth-core.ts';
import { getAccessMeta, getRateLimitMeta } from '../shared/orpc-meta.ts';
import { S8Contract } from '../shared/contracts-zod.ts';
import { isAllowedRpcMethod, ProtocolGuardHandlerPlugin } from '../shared/protocol-guard.ts';
import { projectAccessMetaToOpenApi } from '../shared/openapi-access.ts';

export interface StageAS8Context {
  readonly headers: Headers;
  readonly requestUrl: string;
  readonly signal?: AbortSignal;
  readonly resHeaders?: Headers;
  readonly principal?: BenchPrincipal;
}

export interface StageAS8App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
  readonly authEngine: BenchAuthEngine;
  readonly rateLimiter: GcraRateLimiter;
  // deno-lint-ignore no-explicit-any
  readonly router: any;
  // deno-lint-ignore no-explicit-any
  readonly getOpenApiSpec: () => Promise<any>;
}

export async function createStageAS8App(options?: {
  readonly readerToken?: string;
  readonly writerToken?: string;
  readonly adminToken?: string;
  readonly authSecret?: string;
  readonly rateLimitPerMin?: number;
}): Promise<StageAS8App> {
  const readerToken = options?.readerToken ?? Deno.env.get('READER_TOKEN') ?? 'tok-reader';
  const writerToken = options?.writerToken ?? Deno.env.get('WRITER_TOKEN') ?? 'tok-writer';
  const adminToken = options?.adminToken ?? Deno.env.get('ADMIN_TOKEN') ?? 'tok-admin';
  const authSecret = options?.authSecret ?? Deno.env.get('AUTH_SECRET') ??
    'wave2-s8-benchmark-secret';
  const defaultLimit = options?.rateLimitPerMin ?? 1_000_000;

  const hmacKey = await importHs256Key(authSecret);
  const authEngine = new BenchAuthEngine({
    hmacKey,
    readerToken,
    writerToken,
    adminToken,
  });
  const rateLimiter = new GcraRateLimiter();

  const impl = implement(S8Contract).$context<StageAS8Context>();

  const procedureAuthAndQuotaMiddleware = impl.middleware(
    async ({ context, procedure, next }) => {
      const access = getAccessMeta(procedure);
      if (!access || access.authentication === 'none') {
        return await next();
      }

      const queryTok = access.allowQueryToken
        ? parseQueryTokenFromUrl(context.requestUrl)
        : null;
      const token = extractBearerToken(context.headers.get('authorization'), queryTok);
      const result = await authEngine.authenticateToken(token);
      if (!result.ok) {
        authEngine.rejected401 += 1;
        throw new ORPCError('UNAUTHORIZED', { message: result.reason });
      }

      if (access.roles && access.roles.length > 0) {
        if (!authEngine.hasAnyRole(result.principal, access.roles)) {
          authEngine.rejected403 += 1;
          throw new ORPCError('FORBIDDEN', { message: 'authz.forbidden' });
        }
      }

      const quota = getRateLimitMeta(procedure);
      const limit = quota ? Math.min(quota.limit, defaultLimit) : defaultLimit;
      const windowMs = quota?.windowMs ?? 60_000;
      const decision = rateLimiter.consume(
        `${result.principal.subject}:${getOpenAPIMeta(procedure)?.path ?? 'rpc'}`,
        limit,
        windowMs,
      );
      if (!decision.allowed) {
        context.resHeaders?.set('Retry-After', String(decision.retryAfterSeconds));
        throw new ORPCError('TOO_MANY_REQUESTS', {
          message: 'Too many requests',
          data: { retryAfter: decision.retryAfterSeconds, limit },
        });
      }

      authEngine.authorizedRequests += 1;
      return await next({
        context: {
          principal: result.principal,
        },
      });
    },
  );

  const authed = impl.use(procedureAuthAndQuotaMiddleware);

  const router = impl.router({
    up: authed.up.handler(() => ({ ok: true })),
    publicPing: authed.publicPing.handler(() => ({ ok: true })),
    authIssue: authed.authIssue.handler(async ({ input }) => {
      const token = await signHs256Jwt(hmacKey, input.sub, input.role);
      return { token, sub: input.sub, role: input.role };
    }),
    authRevoke: authed.authRevoke.handler(({ input }) => {
      authEngine.revoke(input.token);
      return { revoked: true };
    }),
    protectedChirps: authed.protectedChirps.handler(({ context }) => {
      const principal = context.principal!;
      return {
        principal: principal.subject,
        role: principal.role,
        items: [{ id: 1, text: 'Chirp 1' }],
      };
    }),
    protectedAdmin: authed.protectedAdmin.handler(({ context }) => {
      const principal = context.principal!;
      return {
        principal: principal.subject,
        role: 'admin',
        ok: true,
      };
    }),
    protectedPublish: authed.protectedPublish.handler(({ input }) => {
      const seq = authEngine.publish(input.text);
      return { ok: true, seq };
    }),
    protectedStream: authed.protectedStream.handler(({ context, signal }) => {
      const principal = context.principal!;
      const stream = authEngine.createSseStream(principal.rawToken, signal ?? context.signal);
      return {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        },
        body: stream,
      };
    }),
    stats: authed.stats.handler(() => authEngine.stats()),
  });

  const openApiGenerator = new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  });
  let cachedSpec: Awaited<ReturnType<typeof openApiGenerator.generate>> | undefined;
  const getOpenApiSpec = async () => {
    if (!cachedSpec) {
      const raw = await openApiGenerator.generate(router, {
        base: {
          info: { title: 'Stage A S8 Auth API', version: '1.0.0' },
          components: {
            securitySchemes: {
              bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
            },
          },
        },
      });
      cachedSpec = projectAccessMetaToOpenApi(raw, router);
    }
    return cachedSpec!;
  };

  const errorStatuses = {
    ...COMMON_ERROR_STATUSES,
    CLIENT_UPGRADE_REQUIRED: 426,
  };

  const openApiHandler = new OpenAPIHandler(router, {
    errorStatuses,
    plugins: [
      new ResponseHeadersHandlerPlugin(),
      new OpenAPIReferenceHandlerPlugin({
        specPath: '/api/openapi.json',
        docsPath: '/api/docs',
        docsTitle: 'Stage A S8 API Reference',
        spec: () => getOpenApiSpec(),
      }),
    ],
  });

  const rpcHandler = new RPCHandler(router, {
    errorStatuses,
    allowMethods: isAllowedRpcMethod,
    plugins: [
      new ProtocolGuardHandlerPlugin(),
      new CORSHandlerPlugin({
        origin: '*',
        allowHeaders: ['Content-Type', 'Authorization', 'X-NetScript-RPC-Protocol'],
        exposeHeaders: ['Retry-After', 'Vary'],
      }),
      new GetMethodCsrfProtectionHandlerPlugin(),
      new ResponseHeadersHandlerPlugin(),
    ],
  });

  const RoutesLayer = Layer.mergeAll(
    HttpRouter.add(
      '*',
      '/api/rpc/*',
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          rpcHandler.handle(webReq, {
            prefix: '/api/rpc',
            context: {
              headers: webReq.headers,
              requestUrl: webReq.url,
              signal: webReq.signal,
            },
          })
        );
        if (matched) return HttpServerResponse.raw(response, { status: response.status });
        return HttpServerResponse.jsonUnsafe(
          { error: 'NOT_FOUND', message: 'RPC procedure not found' },
          { status: 404 },
        );
      }),
    ),
    HttpRouter.add(
      '*',
      '/*',
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          openApiHandler.handle(webReq, {
            context: {
              headers: webReq.headers,
              requestUrl: webReq.url,
              signal: webReq.signal,
            },
          })
        );
        if (matched) return HttpServerResponse.raw(response, { status: response.status });
        return HttpServerResponse.jsonUnsafe(
          { error: 'NOT_FOUND', message: 'Route not found' },
          { status: 404 },
        );
      }),
    ),
  );

  const { handler, dispose, ready } = HttpRouter.toWebHandler(
    RoutesLayer.pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  );
  await ready();

  return {
    handler,
    dispose,
    authEngine,
    rateLimiter,
    router,
    getOpenApiSpec,
  };
}
