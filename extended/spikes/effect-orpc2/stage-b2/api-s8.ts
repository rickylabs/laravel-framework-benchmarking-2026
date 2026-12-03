import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import {
  HttpMiddleware,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http';
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiScalar,
  HttpApiSecurity,
  OpenApi,
} from 'effect/http-api';
import {
  type BenchRole,
  parseQueryTokenFromUrl,
} from '../shared/auth-core.ts';
import {
  EffectAuthIssueInputSchema,
  EffectAuthIssueOutputSchema,
  EffectAuthRevokeInputSchema,
  EffectAuthRevokeOutputSchema,
  EffectProtectedAdminOutputSchema,
  EffectProtectedChirpsOutputSchema,
  EffectProtectedPublishInputSchema,
  EffectProtectedPublishOutputSchema,
  EffectS8StatsOutputSchema,
  EffectUpOutputSchema,
} from '../shared/schemas-effect.ts';
import {
  AuthService,
  CurrentPrincipal,
  RateLimitService,
} from '../shared/effect-services.ts';

export class HttpUnauthorizedError extends Schema.TaggedError<HttpUnauthorizedError>()(
  'HttpUnauthorizedError',
  {
    code: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {}

export class HttpForbiddenError extends Schema.TaggedError<HttpForbiddenError>()(
  'HttpForbiddenError',
  {
    code: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

export class HttpTooManyRequestsError extends Schema.TaggedError<HttpTooManyRequestsError>()(
  'HttpTooManyRequestsError',
  {
    code: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 429 },
) {}

export class RequiredRoles extends Context.Reference<readonly BenchRole[]>(
  'spike/RequiredRoles',
  { defaultValue: () => [] },
) {}

export class AllowQueryToken extends Context.Reference<boolean>(
  'spike/AllowQueryToken',
  { defaultValue: () => false },
) {}

export class BearerAuthMiddleware extends HttpApiMiddleware.Service<
  BearerAuthMiddleware,
  {
    provides: CurrentPrincipal;
    requires: AuthService | RateLimitService;
  }
>()('spike/BearerAuthMiddleware', {
  security: {
    bearer: HttpApiSecurity.bearer,
  },
  error: [HttpUnauthorizedError, HttpForbiddenError, HttpTooManyRequestsError],
}) {}

export const S8PureApi = HttpApi.make('pure-s8-api')
  .add(
    HttpApiGroup.make('public')
      .add(
        HttpApiEndpoint.get('up', '/up', {
          success: EffectUpOutputSchema,
        }),
        HttpApiEndpoint.get('ping', '/public/ping', {
          success: EffectUpOutputSchema,
        }),
        HttpApiEndpoint.post('issue', '/auth/issue', {
          payload: EffectAuthIssueInputSchema,
          success: EffectAuthIssueOutputSchema,
        }),
        HttpApiEndpoint.post('revoke', '/auth/revoke', {
          payload: EffectAuthRevokeInputSchema,
          success: EffectAuthRevokeOutputSchema,
        }),
        HttpApiEndpoint.get('stats', '/stats', {
          success: EffectS8StatsOutputSchema,
        }),
      ),
    HttpApiGroup.make('protected')
      .add(
        HttpApiEndpoint.get('chirps', '/protected/chirps', {
          success: EffectProtectedChirpsOutputSchema,
        }).annotate(RequiredRoles, ['reader']),
        HttpApiEndpoint.get('admin', '/protected/admin', {
          success: EffectProtectedAdminOutputSchema,
        }).annotate(RequiredRoles, ['admin']),
        HttpApiEndpoint.post('publish', '/protected/publish', {
          payload: EffectProtectedPublishInputSchema,
          success: EffectProtectedPublishOutputSchema,
        }).annotate(RequiredRoles, ['writer', 'admin']),
        HttpApiEndpoint.get('stream', '/protected/stream', {
          success: Schema.Any,
        })
          .annotate(RequiredRoles, ['reader'])
          .annotate(AllowQueryToken, true),
      )
      .middleware(BearerAuthMiddleware),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: 'Stage B2 Pure Effect HttpApi S8',
      version: '1.0.0',
    }),
  );

export interface StageB2S8App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
  readonly getOpenApiSpec: () => OpenApi.OpenAPISpec;
}

export async function createStageB2S8App(options?: {
  readonly readerToken?: string;
  readonly writerToken?: string;
  readonly adminToken?: string;
  readonly authSecret?: string;
  readonly rateLimitPerMin?: number;
}): Promise<StageB2S8App> {
  const rateLimitPerMin = options?.rateLimitPerMin ?? 1_000_000;

  const BearerAuthLayer = Layer.effect(
    BearerAuthMiddleware,
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const rateLimit = yield* RateLimitService;

      return BearerAuthMiddleware.of({
        bearer: (httpEffect, { credential, endpoint }) =>
          Effect.gen(function* () {
            const req = yield* HttpServerRequest.HttpServerRequest;
            const allowQuery = Context.get(endpoint.annotations, AllowQueryToken);
            const rawHeaderTok = Redacted.value(credential);
            const token = rawHeaderTok.length > 0
              ? rawHeaderTok
              : (allowQuery ? parseQueryTokenFromUrl(req.url) : null);

            const principal = yield* auth.authenticateToken(token).pipe(
              Effect.mapError((err) =>
                new HttpUnauthorizedError({ code: 'UNAUTHORIZED', message: err.reason })
              ),
            );

            const roles = Context.get(endpoint.annotations, RequiredRoles);
            if (roles.length > 0) {
              yield* auth.authorizeRoles(principal, roles).pipe(
                Effect.mapError((err) =>
                  new HttpForbiddenError({ code: 'FORBIDDEN', message: err.reason })
                ),
              );
            }

            yield* rateLimit.consume(
              `${principal.subject}:${endpoint.path}`,
              rateLimitPerMin,
              60_000,
            ).pipe(
              Effect.mapError(() =>
                new HttpTooManyRequestsError({
                  code: 'TOO_MANY_REQUESTS',
                  message: 'Too many requests',
                })
              ),
            );

            auth.recordAuthorized();
            return yield* Effect.provideService(httpEffect, CurrentPrincipal, principal);
          }),
      });
    }),
  );

  const PublicHandlers = HttpApiBuilder.group(
    S8PureApi,
    'public',
    Effect.fn(function* (handlers) {
      const auth = yield* AuthService;
      return handlers.handleAll({
        up: () => Effect.succeed({ ok: true }),
        ping: () => Effect.succeed({ ok: true }),
        issue: ({ payload }) =>
          auth.signToken(payload.sub, payload.role).pipe(
            Effect.map((token) => ({ token, sub: payload.sub, role: payload.role })),
          ),
        revoke: ({ payload }) => auth.revoke(payload.token).pipe(Effect.as({ revoked: true })),
        stats: () => Effect.sync(() => auth.stats()),
      });
    }),
  );

  const ProtectedHandlers = HttpApiBuilder.group(
    S8PureApi,
    'protected',
    Effect.fn(function* (handlers) {
      const auth = yield* AuthService;
      return handlers
        .handle('chirps', () =>
          Effect.map(CurrentPrincipal, (principal) => ({
            principal: principal.subject,
            role: principal.role,
            items: [{ id: 1, text: 'Chirp 1' }],
          }))
        )
        .handle('admin', () =>
          Effect.map(CurrentPrincipal, (principal) => ({
            principal: principal.subject,
            role: 'admin',
            ok: true,
          }))
        )
        .handle('publish', ({ payload }) =>
          auth.publish(payload.text).pipe(Effect.map((seq) => ({ ok: true, seq })))
        )
        .handleRaw('stream', ({ request }) =>
          Effect.gen(function* () {
            const principal = yield* CurrentPrincipal;
            const webReq = request.source as Request | undefined;
            const stream = auth.createSseStream(principal.rawToken, webReq?.signal);
            return HttpServerResponse.fromWeb(
              new Response(stream, {
                status: 200,
                headers: {
                  'content-type': 'text/event-stream; charset=utf-8',
                  'cache-control': 'no-cache, no-transform',
                  connection: 'keep-alive',
                },
              }),
            );
          })
        );
    }),
  );

  const ServicesLayer = Layer.mergeAll(
    AuthService.layer(options),
    RateLimitService.layer,
  );

  const ApiRoutes = HttpApiBuilder.layer(S8PureApi, {
    openapiPath: '/api/openapi.json',
  }).pipe(
    Layer.provide(Layer.mergeAll(PublicHandlers, ProtectedHandlers)),
    Layer.provide(BearerAuthLayer),
  );

  const DocsRoute = HttpApiScalar.layerCdn(S8PureApi, {
    path: '/api/docs',
  });

  const AppLayer = Layer.mergeAll(ApiRoutes, DocsRoute).pipe(
    Layer.provideMerge(ServicesLayer),
    Layer.provideMerge(HttpServer.layerServices),
    Layer.provideMerge(Layer.succeed(HttpMiddleware.TracerDisabledWhen, () => true)),
  );

  const { handler, dispose, ready } = HttpRouter.toWebHandler(AppLayer, {
    disableLogger: true,
  });
  await ready();

  return {
    handler,
    dispose,
    getOpenApiSpec: () => OpenApi.fromApi(S8PureApi),
  };
}
