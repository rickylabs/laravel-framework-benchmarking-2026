import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import {
  HttpEffect,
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
  HttpApiSecurity,
  OpenApi,
} from 'effect/http-api';
import { type BenchPrincipal, extractBearerToken } from '../shared/auth-core.ts';
import { resolveTraceContext } from '../shared/telemetry.ts';
import {
  EffectAuthorStatsOutputSchema,
  EffectDashboardOutputSchema,
  EffectInternalFeedOutputSchema,
  EffectUnreadNotificationsOutputSchema,
  EffectUpOutputSchema,
} from '../shared/schemas-effect.ts';
import { AuthService, CurrentPrincipal } from '../shared/effect-services.ts';
import { HttpForbiddenError, HttpUnauthorizedError } from './api-s8.ts';

const AuthorIdQuerySchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(10),
);

const AuthorIdBodySchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(10),
);

class BffAuthMiddleware extends HttpApiMiddleware.Service<
  BffAuthMiddleware,
  {
    provides: CurrentPrincipal;
    requires: AuthService;
  }
>()('spike/BffAuthMiddleware', {
  security: {
    bearer: HttpApiSecurity.bearer,
  },
  error: [HttpUnauthorizedError, HttpForbiddenError],
}) {}

interface DashboardCacheEntry {
  readonly authorId: number;
  readonly authorStats: {
    readonly authorId: number;
    readonly username: string;
    readonly chirpCount: number;
    readonly followersCount: number;
    readonly likesTotal: number;
  };
  readonly feed: {
    id: number;
    text: string;
    authorId: number;
  }[];
  readonly unreadCount: number;
}

class InternalBffService extends Context.Service<
  InternalBffService,
  {
    readonly feed: (
      authorId: number,
      authorization: string,
      traceparent: string,
    ) => Effect.Effect<typeof EffectInternalFeedOutputSchema.Type, HttpUnauthorizedError | HttpForbiddenError>;
    readonly authorStats: (
      id: number,
      authorization: string,
      traceparent: string,
    ) => Effect.Effect<typeof EffectAuthorStatsOutputSchema.Type, HttpUnauthorizedError | HttpForbiddenError>;
    readonly notificationsUnread: (
      authorId: number,
      authorization: string,
      traceparent: string,
    ) => Effect.Effect<typeof EffectUnreadNotificationsOutputSchema.Type, HttpUnauthorizedError | HttpForbiddenError>;
  }
>()('spike/InternalBffService') {
  static readonly layer: Layer.Layer<InternalBffService, never, AuthService> = Layer.effect(
    InternalBffService,
    Effect.gen(function* () {
      const auth = yield* AuthService;

      const authenticateHop = (
        authorization: string,
        traceparent: string,
      ): Effect.Effect<
        { readonly principal: BenchPrincipal; readonly traceId: string },
        HttpUnauthorizedError | HttpForbiddenError
      > =>
        Effect.gen(function* () {
          const { traceId } = resolveTraceContext(traceparent);
          const token = extractBearerToken(authorization);
          const principal = yield* auth.authenticateToken(token).pipe(
            Effect.mapError((err) =>
              new HttpUnauthorizedError({ code: 'UNAUTHORIZED', message: err.reason })
            ),
          );
          yield* auth.authorizeRoles(principal, ['reader']).pipe(
            Effect.mapError((err) =>
              new HttpForbiddenError({ code: 'FORBIDDEN', message: err.reason })
            ),
          );
          return { principal, traceId };
        });

      return InternalBffService.of({
        feed: (authorId, authorization, traceparent) =>
          Effect.map(authenticateHop(authorization, traceparent), ({ principal, traceId }) => ({
            items: Array.from({ length: 20 }, (_, idx) => {
              const id = (authorId - 1) * 20 + idx + 1;
              return {
                id,
                text: `Chirp ${id} by author${authorId}`,
                authorId,
              };
            }),
            traceId,
            authorized: Boolean(principal),
          })),
        authorStats: (id, authorization, traceparent) =>
          Effect.map(authenticateHop(authorization, traceparent), ({ principal, traceId }) => ({
            authorId: id,
            username: `author${id}`,
            chirpCount: 20,
            followersCount: 100 + id * 20,
            likesTotal: 500 + id * 40,
            traceId,
            authorized: Boolean(principal),
          })),
        notificationsUnread: (authorId, authorization, traceparent) =>
          Effect.map(authenticateHop(authorization, traceparent), ({ principal, traceId }) => ({
            authorId,
            unreadCount: (authorId % 5) + 3,
            traceId,
            authorized: Boolean(principal),
          })),
      });
    }),
  );
}

export const S2PureApi = HttpApi.make('pure-s2-api')
  .add(
    HttpApiGroup.make('public').add(
      HttpApiEndpoint.get('up', '/up', {
        success: EffectUpOutputSchema,
      }),
      HttpApiEndpoint.get('stats', '/stats', {
        success: Schema.Struct({
          mode: Schema.String,
          cacheHits: Schema.Int,
          cacheMisses: Schema.Int,
          internalHops: Schema.Int,
        }),
      }),
    ),
    HttpApiGroup.make('bff')
      .add(
        HttpApiEndpoint.get('dashboard', '/bff/dashboard', {
          query: Schema.Struct({
            authorId: AuthorIdQuerySchema,
            bypassCache: Schema.optional(Schema.String),
          }),
          success: EffectDashboardOutputSchema,
        }),
        HttpApiEndpoint.post('invalidate', '/bff/invalidate', {
          payload: Schema.Struct({ authorId: AuthorIdBodySchema }),
          success: Schema.Struct({ invalidated: Schema.Boolean, authorId: Schema.Int }),
        }),
      )
      .middleware(BffAuthMiddleware),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: 'Stage B2 Pure Effect HttpApi S2 BFF',
      version: '1.0.0',
    }),
  );

export interface StageB2S2App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export async function createStageB2S2App(options?: {
  readonly readerToken?: string;
  readonly writerToken?: string;
  readonly adminToken?: string;
  readonly authSecret?: string;
}): Promise<StageB2S2App> {
  const kv = await Deno.openKv(':memory:');
  let cacheHits = 0;
  let cacheMisses = 0;
  let internalHops = 0;

  const BffAuthLayer = Layer.effect(
    BffAuthMiddleware,
    Effect.gen(function* () {
      const auth = yield* AuthService;
      return BffAuthMiddleware.of({
        bearer: (httpEffect, { credential }) =>
          Effect.gen(function* () {
            const rawToken = Redacted.value(credential);
            const principal = yield* auth.authenticateToken(rawToken.length > 0 ? rawToken : null)
              .pipe(
                Effect.mapError((err) =>
                  new HttpUnauthorizedError({ code: 'UNAUTHORIZED', message: err.reason })
                ),
              );
            yield* auth.authorizeRoles(principal, ['reader']).pipe(
              Effect.mapError((err) =>
                new HttpForbiddenError({ code: 'FORBIDDEN', message: err.reason })
              ),
            );
            return yield* Effect.provideService(httpEffect, CurrentPrincipal, principal);
          }),
      });
    }),
  );

  const PublicHandlers = HttpApiBuilder.group(
    S2PureApi,
    'public',
    Effect.fn(function* (handlers) {
      return handlers.handleAll({
        up: () => Effect.succeed({ ok: true }),
        stats: () =>
          Effect.sync(() => ({
            mode: 'pure-effect-service',
            cacheHits,
            cacheMisses,
            internalHops,
          })),
      });
    }),
  );

  const BffHandlers = HttpApiBuilder.group(
    S2PureApi,
    'bff',
    Effect.fn(function* (handlers) {
      const internal = yield* InternalBffService;

      const fetchThreeHops = (authorization: string, authorId: number, traceparent: string) =>
        Effect.gen(function* () {
          const [feedRes, statsRes, unreadRes] = yield* Effect.all(
            [
              internal.feed(authorId, authorization, traceparent),
              internal.authorStats(authorId, authorization, traceparent),
              internal.notificationsUnread(authorId, authorization, traceparent),
            ],
            { concurrency: 'unbounded' },
          );
          internalHops += 3;
          return { feedRes, statsRes, unreadRes };
        });

      const setCacheHeader = (value: 'HIT' | 'MISS' | 'BYPASS') =>
        HttpEffect.appendPreResponseHandler((_req, res) =>
          Effect.succeed(HttpServerResponse.setHeader(res, 'x-cache', value))
        );

      return handlers.handleAll({
        dashboard: ({ query, request }) =>
          Effect.gen(function* () {
            const authHeader = request.headers.authorization ?? '';
            const { traceparent, traceId } = resolveTraceContext(request.headers.traceparent);
            const cacheControl = request.headers['cache-control'] ?? '';
            const bypassCache = query.bypassCache === '1' || /\bno-cache\b/i.test(cacheControl);

            if (bypassCache) {
              const { feedRes, statsRes, unreadRes } = yield* fetchThreeHops(
                authHeader,
                query.authorId,
                traceparent,
              );
              yield* setCacheHeader('BYPASS');
              return {
                authorId: query.authorId,
                mode: 'pure-effect-service',
                cache: 'BYPASS',
                authorStats: {
                  authorId: statsRes.authorId,
                  username: statsRes.username,
                  chirpCount: statsRes.chirpCount,
                  followersCount: statsRes.followersCount,
                  likesTotal: statsRes.likesTotal,
                },
                feed: [...feedRes.items],
                unreadCount: unreadRes.unreadCount,
                traceparent,
                hops: [
                  { service: 'feed', traceId: feedRes.traceId, authorized: feedRes.authorized },
                  {
                    service: 'author-stats',
                    traceId: statsRes.traceId,
                    authorized: statsRes.authorized,
                  },
                  {
                    service: 'notifications',
                    traceId: unreadRes.traceId,
                    authorized: unreadRes.authorized,
                  },
                ],
              };
            }

            const cacheKey = ['s2-bff', 'dashboard', query.authorId] as const;
            const existing = yield* Effect.promise(() => kv.get<DashboardCacheEntry>(cacheKey));
            if (existing.value) {
              cacheHits += 1;
              yield* setCacheHeader('HIT');
              return {
                authorId: query.authorId,
                mode: 'pure-effect-service',
                cache: 'HIT',
                authorStats: existing.value.authorStats,
                feed: existing.value.feed,
                unreadCount: existing.value.unreadCount,
                traceparent,
                hops: [
                  { service: 'feed', traceId, authorized: true },
                  { service: 'author-stats', traceId, authorized: true },
                  { service: 'notifications', traceId, authorized: true },
                ],
              };
            }

            const { feedRes, statsRes, unreadRes } = yield* fetchThreeHops(
              authHeader,
              query.authorId,
              traceparent,
            );
            cacheMisses += 1;
            const entry: DashboardCacheEntry = {
              authorId: query.authorId,
              authorStats: {
                authorId: statsRes.authorId,
                username: statsRes.username,
                chirpCount: statsRes.chirpCount,
                followersCount: statsRes.followersCount,
                likesTotal: statsRes.likesTotal,
              },
              feed: [...feedRes.items],
              unreadCount: unreadRes.unreadCount,
            };
            yield* Effect.promise(() => kv.set(cacheKey, entry));

            yield* setCacheHeader('MISS');
            return {
              authorId: query.authorId,
              mode: 'pure-effect-service',
              cache: 'MISS',
              authorStats: entry.authorStats,
              feed: entry.feed,
              unreadCount: entry.unreadCount,
              traceparent,
              hops: [
                { service: 'feed', traceId: feedRes.traceId, authorized: feedRes.authorized },
                {
                  service: 'author-stats',
                  traceId: statsRes.traceId,
                  authorized: statsRes.authorized,
                },
                {
                  service: 'notifications',
                  traceId: unreadRes.traceId,
                  authorized: unreadRes.authorized,
                },
              ],
            };
          }),
        invalidate: ({ payload }) =>
          Effect.promise(() => kv.delete(['s2-bff', 'dashboard', payload.authorId])).pipe(
            Effect.as({ invalidated: true, authorId: payload.authorId }),
          ),
      });
    }),
  );

  const AuthLayer = AuthService.layer(options);
  const InternalLayer = InternalBffService.layer.pipe(Layer.provide(AuthLayer));

  const AppLayer = HttpApiBuilder.layer(S2PureApi, {
    openapiPath: '/api/openapi.json',
  }).pipe(
    Layer.provide(Layer.mergeAll(PublicHandlers, BffHandlers)),
    Layer.provide(BffAuthLayer),
    Layer.provideMerge(AuthLayer),
    Layer.provideMerge(InternalLayer),
    Layer.provideMerge(HttpServer.layerServices),
    Layer.provideMerge(Layer.succeed(HttpMiddleware.TracerDisabledWhen, () => true)),
  );

  const { handler, dispose: disposeHttp, ready } = HttpRouter.toWebHandler(AppLayer, {
    disableLogger: true,
  });
  await ready();

  return {
    handler,
    dispose: async () => {
      kv.close();
      await disposeHttp();
    },
  };
}
