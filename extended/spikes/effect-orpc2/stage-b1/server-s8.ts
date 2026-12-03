import '@orpc/effect/extensions/effect';
import '@orpc/effect/extensions/schema';
import { Context, Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { COMMON_ERROR_STATUSES } from '@orpc/client';
import {
  EffectSchemaToJsonSchemaConverter,
  middlewareGen,
  type WithEffectContext,
} from '@orpc/effect';
import { getOpenAPIMeta, OpenAPIGenerator } from '@orpc/openapi';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { OpenAPIReferenceHandlerPlugin } from '@orpc/openapi/plugins';
import { implement } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import {
  CORSHandlerPlugin,
  GetMethodCsrfProtectionHandlerPlugin,
  ResponseHeadersHandlerPlugin,
} from '@orpc/server/plugins';
import {
  extractBearerToken,
  parseQueryTokenFromUrl,
} from '../shared/auth-core.ts';
import { getAccessMeta, getRateLimitMeta } from '../shared/orpc-meta.ts';
import { isAllowedRpcMethod, ProtocolGuardHandlerPlugin } from '../shared/protocol-guard.ts';
import { projectAccessMetaToOpenApi } from '../shared/openapi-access.ts';
import { S8ContractEffect } from './contracts-effect.ts';
import {
  AuthService,
  bridgeDomainErrorToORPC,
  CurrentPrincipal,
  RateLimitService,
} from './services.ts';

export interface StageB1S8Context extends WithEffectContext<AuthService | RateLimitService> {
  readonly headers: Headers;
  readonly requestUrl: string;
  readonly signal?: AbortSignal;
  readonly resHeaders?: Headers;
}

export interface StageB1S8App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
  // deno-lint-ignore no-explicit-any
  readonly router: any;
  // deno-lint-ignore no-explicit-any
  readonly getOpenApiSpec: () => Promise<any>;
}

export async function createStageB1S8App(options?: {
  readonly readerToken?: string;
  readonly writerToken?: string;
  readonly adminToken?: string;
  readonly authSecret?: string;
  readonly rateLimitPerMin?: number;
}): Promise<StageB1S8App> {
  const defaultLimit = options?.rateLimitPerMin ?? 1_000_000;

  const impl = implement(S8ContractEffect).$context<StageB1S8Context>();

  const effectAuthMiddleware = middlewareGen<
    StageB1S8Context,
    WithEffectContext<AuthService | RateLimitService | CurrentPrincipal>
  >(function* ({ context, procedure, next }) {
    const access = getAccessMeta(procedure);
    if (!access || access.authentication === 'none') {
      return yield* next({
        context: {
          'effect/context': context['effect/context'] as Context.Context<
            AuthService | RateLimitService | CurrentPrincipal
          >,
        },
      });
    }

    const auth = yield* AuthService;
    const rateLimit = yield* RateLimitService;

    const queryTok = access.allowQueryToken
      ? parseQueryTokenFromUrl(context.requestUrl)
      : null;
    const token = extractBearerToken(context.headers.get('authorization'), queryTok);

    const principal = yield* auth.authenticateToken(token);
    if (access.roles && access.roles.length > 0) {
      yield* auth.authorizeRoles(principal, access.roles);
    }

    const quota = getRateLimitMeta(procedure);
    const limit = quota ? Math.min(quota.limit, defaultLimit) : defaultLimit;
    const windowMs = quota?.windowMs ?? 60_000;
    yield* rateLimit.consume(
      `${principal.subject}:${getOpenAPIMeta(procedure)?.path ?? 'rpc'}`,
      limit,
      windowMs,
    );

    auth.recordAuthorized();

    const updatedEffectCtx = Context.add(
      context['effect/context'],
      CurrentPrincipal,
      principal,
    );

    return yield* next({
      context: {
        'effect/context': updatedEffectCtx,
      },
    });
  });

  const authed = impl.use(effectAuthMiddleware);

  const router = impl.router({
    up: authed.up.effect(function* () {
      return { ok: true };
    }),
    publicPing: authed.publicPing.effect(function* () {
      return { ok: true };
    }),
    authIssue: authed.authIssue.effect(function* (_opts, input) {
      const auth = yield* AuthService;
      const token = yield* auth.signToken(input.sub, input.role);
      return { token, sub: input.sub, role: input.role };
    }),
    authRevoke: authed.authRevoke.effect(function* (_opts, input) {
      const auth = yield* AuthService;
      yield* auth.revoke(input.token);
      return { revoked: true };
    }),
    protectedChirps: authed.protectedChirps.effect(function* () {
      const principal = yield* CurrentPrincipal;
      return {
        principal: principal.subject,
        role: principal.role,
        items: [{ id: 1, text: 'Chirp 1' }],
      };
    }),
    protectedAdmin: authed.protectedAdmin.effect(function* () {
      const principal = yield* CurrentPrincipal;
      return {
        principal: principal.subject,
        role: 'admin',
        ok: true,
      };
    }),
    protectedPublish: authed.protectedPublish.effect(function* (_opts, input) {
      const auth = yield* AuthService;
      const seq = yield* auth.publish(input.text);
      return { ok: true, seq };
    }),
    protectedStream: authed.protectedStream.effect(function* ({ context, signal }) {
      const principal = yield* CurrentPrincipal;
      const auth = yield* AuthService;
      const stream = auth.createSseStream(principal.rawToken, signal ?? context.signal);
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
    stats: authed.stats.effect(function* () {
      const auth = yield* AuthService;
      return auth.stats();
    }),
  });

  const openApiGenerator = new OpenAPIGenerator({
    converters: [new EffectSchemaToJsonSchemaConverter({ cache: true })],
  });
  let cachedSpec: Awaited<ReturnType<typeof openApiGenerator.generate>> | undefined;
  const getOpenApiSpec = async () => {
    if (!cachedSpec) {
      const raw = await openApiGenerator.generate(router, {
        base: {
          info: { title: 'Stage B1 @orpc/effect S8 API', version: '1.0.0' },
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
        docsTitle: 'Stage B1 @orpc/effect S8 Reference',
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

  const ServicesLayer = Layer.mergeAll(
    AuthService.layer(options),
    RateLimitService.layer,
  );

  const RoutesLayer = Layer.mergeAll(
    HttpRouter.add(
      '*',
      '/api/rpc/*',
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const effectCtx = yield* Effect.context<AuthService | RateLimitService>();
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          rpcHandler.handle(webReq, {
            prefix: '/api/rpc',
            context: {
              headers: webReq.headers,
              requestUrl: webReq.url,
              signal: webReq.signal,
              'effect/context': effectCtx,
              'effect/wrap': bridgeDomainErrorToORPC,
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
        const effectCtx = yield* Effect.context<AuthService | RateLimitService>();
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          openApiHandler.handle(webReq, {
            context: {
              headers: webReq.headers,
              requestUrl: webReq.url,
              signal: webReq.signal,
              'effect/context': effectCtx,
              'effect/wrap': bridgeDomainErrorToORPC,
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

  const AppLayer = RoutesLayer.pipe(
    Layer.provideMerge(ServicesLayer),
    Layer.provideMerge(HttpServer.layerServices),
  );

  const { handler, dispose, ready } = HttpRouter.toWebHandler(AppLayer, {
    disableLogger: true,
  });
  await ready();

  return { handler, dispose, router, getOpenApiSpec };
}
