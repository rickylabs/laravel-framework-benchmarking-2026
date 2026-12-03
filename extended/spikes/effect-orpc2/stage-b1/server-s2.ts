import '@orpc/effect/extensions/effect';
import '@orpc/effect/extensions/schema';
import { Context, Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { COMMON_ERROR_STATUSES } from '@orpc/client';
import {
  createEffectClient,
  middlewareGen,
  type WithEffectContext,
} from '@orpc/effect';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { createRouterClient, implement } from '@orpc/server';
import { ResponseHeadersHandlerPlugin } from '@orpc/server/plugins';
import {
  type BenchPrincipal,
  extractBearerToken,
} from '../shared/auth-core.ts';
import { getAccessMeta } from '../shared/orpc-meta.ts';
import { resolveTraceContext } from '../shared/telemetry.ts';
import { S2BffContractEffect, S2InternalContractEffect } from './contracts-effect.ts';
import {
  AuthService,
  bridgeDomainErrorToORPC,
  CurrentPrincipal,
} from './services.ts';

class TraceIdRef extends Context.Service<TraceIdRef, string>()('spike/TraceIdRef') {}

interface InternalEffectContext extends WithEffectContext<AuthService> {
  readonly authorization?: string;
  readonly traceparent?: string;
}

interface BffEffectContext extends WithEffectContext<AuthService> {
  readonly headers: Headers;
  readonly resHeaders?: Headers;
}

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

export interface StageB1S2App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export async function createStageB1S2App(options?: {
  readonly readerToken?: string;
  readonly writerToken?: string;
  readonly adminToken?: string;
  readonly authSecret?: string;
}): Promise<StageB1S2App> {
  const kv = await Deno.openKv(':memory:');
  let cacheHits = 0;
  let cacheMisses = 0;
  let internalHops = 0;

  // Internal 3-procedure router with @orpc/effect middlewareGen AuthN/RBAC + traceId
  const internalImpl = implement(S2InternalContractEffect).$context<InternalEffectContext>();
  const internalAuthMiddleware = middlewareGen<
    InternalEffectContext,
    WithEffectContext<AuthService | CurrentPrincipal | TraceIdRef>
  >(function* ({ context, procedure, next }) {
    const access = getAccessMeta(procedure);
    const { traceId } = resolveTraceContext(context.traceparent);
    const withTrace = Context.add(context['effect/context'], TraceIdRef, traceId);

    if (!access || access.authentication === 'none') {
      return yield* next({
        context: {
          'effect/context': withTrace as Context.Context<
            AuthService | CurrentPrincipal | TraceIdRef
          >,
        },
      });
    }

    const auth = yield* AuthService;
    const token = extractBearerToken(context.authorization);
    const principal: BenchPrincipal = yield* auth.authenticateToken(token);
    if (access.roles && access.roles.length > 0) {
      yield* auth.authorizeRoles(principal, access.roles);
    }

    return yield* next({
      context: {
        'effect/context': Context.add(withTrace, CurrentPrincipal, principal),
      },
    });
  });

  const internalAuthed = internalImpl.use(internalAuthMiddleware);
  const internalRouter = internalImpl.router({
    feed: internalAuthed.feed.effect(function* (_opts, input) {
      const traceId = yield* TraceIdRef;
      const principal = yield* CurrentPrincipal;
      const items = Array.from({ length: 20 }, (_, idx) => {
        const id = (input.authorId - 1) * 20 + idx + 1;
        return {
          id,
          text: `Chirp ${id} by author${input.authorId}`,
          authorId: input.authorId,
        };
      });
      return {
        items,
        traceId,
        authorized: Boolean(principal),
      };
    }),
    authorStats: internalAuthed.authorStats.effect(function* (_opts, input) {
      const traceId = yield* TraceIdRef;
      const principal = yield* CurrentPrincipal;
      return {
        authorId: input.id,
        username: `author${input.id}`,
        chirpCount: 20,
        followersCount: 100 + input.id * 20,
        likesTotal: 500 + input.id * 40,
        traceId,
        authorized: Boolean(principal),
      };
    }),
    notificationsUnread: internalAuthed.notificationsUnread.effect(function* (_opts, input) {
      const traceId = yield* TraceIdRef;
      const principal = yield* CurrentPrincipal;
      return {
        authorId: input.authorId,
        unreadCount: (input.authorId % 5) + 3,
        traceId,
        authorized: Boolean(principal),
      };
    }),
  });

  // Zero-hop router client wrapped with @orpc/effect's createEffectClient
  const rawInternalClient = createRouterClient(internalRouter, {
    context: (clientCtx: {
      readonly authorization: string;
      readonly traceparent: string;
      readonly effectCtx: Context.Context<AuthService>;
    }) => ({
      authorization: clientCtx.authorization,
      traceparent: clientCtx.traceparent,
      'effect/context': clientCtx.effectCtx,
      'effect/wrap': bridgeDomainErrorToORPC,
    }),
  });
  const effectInternalClient = createEffectClient(rawInternalClient);

  const fetchThreeHopsEffect = (
    authorization: string,
    authorId: number,
    traceparent: string,
  ) =>
    Effect.gen(function* () {
      const effectCtx = yield* Effect.context<AuthService>();
      const reqCtx = { context: { authorization, traceparent, effectCtx } };
      const [feedRes, statsRes, unreadRes] = yield* Effect.all(
        [
          effectInternalClient.feed({ authorId }, reqCtx),
          effectInternalClient.authorStats({ id: authorId }, reqCtx),
          effectInternalClient.notificationsUnread({ authorId }, reqCtx),
        ],
        { concurrency: 'unbounded' },
      );
      internalHops += 3;
      return { feedRes, statsRes, unreadRes };
    });

  // Public BFF router
  const bffImpl = implement(S2BffContractEffect).$context<BffEffectContext>();
  const bffAuthMiddleware = middlewareGen<
    BffEffectContext,
    WithEffectContext<AuthService | CurrentPrincipal>
  >(function* ({ context, procedure, next }) {
    const access = getAccessMeta(procedure);
    if (!access || access.authentication === 'none') {
      return yield* next({
        context: {
          'effect/context': context['effect/context'] as Context.Context<
            AuthService | CurrentPrincipal
          >,
        },
      });
    }
    const auth = yield* AuthService;
    const token = extractBearerToken(context.headers.get('authorization'));
    const principal = yield* auth.authenticateToken(token);
    if (access.roles && access.roles.length > 0) {
      yield* auth.authorizeRoles(principal, access.roles);
    }
    return yield* next({
      context: {
        'effect/context': Context.add(context['effect/context'], CurrentPrincipal, principal),
      },
    });
  });

  const bffAuthed = bffImpl.use(bffAuthMiddleware);
  const bffRouter = bffImpl.router({
    up: bffAuthed.up.effect(function* () {
      return { ok: true };
    }),
    dashboard: bffAuthed.dashboard.effect(function* ({ context }, input) {
      const authHeader = context.headers.get('authorization')!;
      const { traceparent, traceId } = resolveTraceContext(
        context.headers.get('traceparent') ?? undefined,
      );
      const cacheControl = context.headers.get('cache-control') ?? '';
      const bypassCache = input.bypassCache === '1' || /\bno-cache\b/i.test(cacheControl);

      if (bypassCache) {
        const { feedRes, statsRes, unreadRes } = yield* fetchThreeHopsEffect(
          authHeader,
          input.authorId,
          traceparent,
        );
        context.resHeaders?.set('X-Cache', 'BYPASS');
        return {
          authorId: input.authorId,
          mode: 'effect-router-client-v2',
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
            { service: 'author-stats', traceId: statsRes.traceId, authorized: statsRes.authorized },
            {
              service: 'notifications',
              traceId: unreadRes.traceId,
              authorized: unreadRes.authorized,
            },
          ],
        };
      }

      const cacheKey = ['s2-bff', 'dashboard', input.authorId] as const;
      const existing = yield* Effect.promise(() => kv.get<DashboardCacheEntry>(cacheKey));
      if (existing.value) {
        cacheHits += 1;
        context.resHeaders?.set('X-Cache', 'HIT');
        return {
          authorId: input.authorId,
          mode: 'effect-router-client-v2',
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

      const { feedRes, statsRes, unreadRes } = yield* fetchThreeHopsEffect(
        authHeader,
        input.authorId,
        traceparent,
      );
      cacheMisses += 1;
      const entry: DashboardCacheEntry = {
        authorId: input.authorId,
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

      context.resHeaders?.set('X-Cache', 'MISS');
      return {
        authorId: input.authorId,
        mode: 'effect-router-client-v2',
        cache: 'MISS',
        authorStats: entry.authorStats,
        feed: entry.feed,
        unreadCount: entry.unreadCount,
        traceparent,
        hops: [
          { service: 'feed', traceId: feedRes.traceId, authorized: feedRes.authorized },
          { service: 'author-stats', traceId: statsRes.traceId, authorized: statsRes.authorized },
          {
            service: 'notifications',
            traceId: unreadRes.traceId,
            authorized: unreadRes.authorized,
          },
        ],
      };
    }),
    invalidate: bffAuthed.invalidate.effect(function* (_opts, input) {
      yield* Effect.promise(() => kv.delete(['s2-bff', 'dashboard', input.authorId]));
      return { invalidated: true, authorId: input.authorId };
    }),
    stats: bffAuthed.stats.effect(function* () {
      return {
        mode: 'effect-router-client-v2',
        cacheHits,
        cacheMisses,
        internalHops,
      };
    }),
  });

  const openApiHandler = new OpenAPIHandler(bffRouter, {
    errorStatuses: COMMON_ERROR_STATUSES,
    plugins: [new ResponseHeadersHandlerPlugin()],
  });

  const RoutesLayer = HttpRouter.add(
    '*',
    '/*',
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const effectCtx = yield* Effect.context<AuthService>();
      const webReq = req.source as Request;
      const { matched, response } = yield* Effect.promise(() =>
        openApiHandler.handle(webReq, {
          context: {
            headers: webReq.headers,
            'effect/context': effectCtx,
            'effect/wrap': bridgeDomainErrorToORPC,
          },
        })
      );
      if (matched) return HttpServerResponse.raw(response, { status: response.status });
      return HttpServerResponse.text('Not Found', { status: 404 });
    }),
  );

  const AppLayer = RoutesLayer.pipe(
    Layer.provideMerge(AuthService.layer(options)),
    Layer.provideMerge(HttpServer.layerServices),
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
