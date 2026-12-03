import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/client';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { createRouterClient, implement } from '@orpc/server';
import { ResponseHeadersHandlerPlugin } from '@orpc/server/plugins';
import {
  BenchAuthEngine,
  type BenchPrincipal,
  extractBearerToken,
  importHs256Key,
} from '../shared/auth-core.ts';
import { getAccessMeta } from '../shared/orpc-meta.ts';
import { S2BffContract, S2InternalContract } from '../shared/contracts-zod.ts';
import { resolveTraceContext } from '../shared/telemetry.ts';

interface InternalContext {
  readonly authorization?: string;
  readonly traceparent?: string;
  readonly traceId?: string;
  readonly principal?: BenchPrincipal;
}

interface BffContext {
  readonly headers: Headers;
  readonly resHeaders?: Headers;
  readonly principal?: BenchPrincipal;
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

export interface StageAS2App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export async function createStageAS2App(options?: {
  readonly readerToken?: string;
  readonly writerToken?: string;
  readonly adminToken?: string;
  readonly authSecret?: string;
}): Promise<StageAS2App> {
  const readerToken = options?.readerToken ?? Deno.env.get('READER_TOKEN') ?? 'tok-reader';
  const writerToken = options?.writerToken ?? Deno.env.get('WRITER_TOKEN') ?? 'tok-writer';
  const adminToken = options?.adminToken ?? Deno.env.get('ADMIN_TOKEN') ?? 'tok-admin';
  const authSecret = options?.authSecret ?? Deno.env.get('AUTH_SECRET') ??
    'wave2-s8-benchmark-secret';

  const hmacKey = await importHs256Key(authSecret);
  const authEngine = new BenchAuthEngine({
    hmacKey,
    readerToken,
    writerToken,
    adminToken,
  });

  const kv = await Deno.openKv(':memory:');
  let cacheHits = 0;
  let cacheMisses = 0;
  let internalHops = 0;

  // Internal 3-procedure router with real oRPC procedure AuthN/RBAC + traceId middleware
  const internalImpl = implement(S2InternalContract).$context<InternalContext>();
  const internalAuthed = internalImpl.use(async ({ context, procedure, next }) => {
    const access = getAccessMeta(procedure);
    const { traceId } = resolveTraceContext(context.traceparent);
    if (!access || access.authentication === 'none') {
      return await next({ context: { traceId } });
    }
    const token = extractBearerToken(context.authorization);
    const res = await authEngine.authenticateToken(token);
    if (!res.ok) {
      throw new ORPCError('UNAUTHORIZED', { message: res.reason });
    }
    if (access.roles?.length && !authEngine.hasAnyRole(res.principal, access.roles)) {
      throw new ORPCError('FORBIDDEN', { message: 'authz.forbidden' });
    }
    return await next({ context: { principal: res.principal, traceId } });
  });

  const internalRouter = internalImpl.router({
    feed: internalAuthed.feed.handler(({ input, context }) => {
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
        traceId: context.traceId!,
        authorized: Boolean(context.principal),
      };
    }),
    authorStats: internalAuthed.authorStats.handler(({ input, context }) => ({
      authorId: input.id,
      username: `author${input.id}`,
      chirpCount: 20,
      followersCount: 100 + input.id * 20,
      likesTotal: 500 + input.id * 40,
      traceId: context.traceId!,
      authorized: Boolean(context.principal),
    })),
    notificationsUnread: internalAuthed.notificationsUnread.handler(({ input, context }) => ({
      authorId: input.authorId,
      unreadCount: (input.authorId % 5) + 3,
      traceId: context.traceId!,
      authorized: Boolean(context.principal),
    })),
  });

  // Zero-hop in-process router client (oRPC v2 createRouterClient)
  const internalClient = createRouterClient(internalRouter, {
    context: (clientCtx: { readonly authorization: string; readonly traceparent: string }) => ({
      authorization: clientCtx.authorization,
      traceparent: clientCtx.traceparent,
    }),
  });

  const fetchThreeHops = async (authorization: string, authorId: number, traceparent: string) => {
    const reqCtx = { context: { authorization, traceparent } };
    const [feedRes, statsRes, unreadRes] = await Promise.all([
      internalClient.feed({ authorId }, reqCtx),
      internalClient.authorStats({ id: authorId }, reqCtx),
      internalClient.notificationsUnread({ authorId }, reqCtx),
    ]);
    internalHops += 3;
    return { feedRes, statsRes, unreadRes };
  };

  // Public BFF router
  const bffImpl = implement(S2BffContract).$context<BffContext>();
  const bffAuthed = bffImpl.use(async ({ context, procedure, next }) => {
    const access = getAccessMeta(procedure);
    if (!access || access.authentication === 'none') {
      return await next();
    }
    const token = extractBearerToken(context.headers.get('authorization'));
    const res = await authEngine.authenticateToken(token);
    if (!res.ok) {
      throw new ORPCError('UNAUTHORIZED', { message: res.reason });
    }
    if (access.roles?.length && !authEngine.hasAnyRole(res.principal, access.roles)) {
      throw new ORPCError('FORBIDDEN', { message: 'authz.forbidden' });
    }
    return await next({ context: { principal: res.principal } });
  });

  const bffRouter = bffImpl.router({
    up: bffAuthed.up.handler(() => ({ ok: true })),
    dashboard: bffAuthed.dashboard.handler(async ({ input, context }) => {
      const authHeader = context.headers.get('authorization')!;
      const { traceparent, traceId } = resolveTraceContext(
        context.headers.get('traceparent') ?? undefined,
      );
      const cacheControl = context.headers.get('cache-control') ?? '';
      const bypassCache = input.bypassCache === '1' || /\bno-cache\b/i.test(cacheControl);

      if (bypassCache) {
        const { feedRes, statsRes, unreadRes } = await fetchThreeHops(
          authHeader,
          input.authorId,
          traceparent,
        );
        context.resHeaders?.set('X-Cache', 'BYPASS');
        return {
          authorId: input.authorId,
          mode: 'router-client-v2',
          cache: 'BYPASS',
          authorStats: {
            authorId: statsRes.authorId,
            username: statsRes.username,
            chirpCount: statsRes.chirpCount,
            followersCount: statsRes.followersCount,
            likesTotal: statsRes.likesTotal,
          },
          feed: feedRes.items,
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
      const existing = await kv.get<DashboardCacheEntry>(cacheKey);
      if (existing.value) {
        cacheHits += 1;
        context.resHeaders?.set('X-Cache', 'HIT');
        return {
          authorId: input.authorId,
          mode: 'router-client-v2',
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

      const { feedRes, statsRes, unreadRes } = await fetchThreeHops(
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
        feed: feedRes.items,
        unreadCount: unreadRes.unreadCount,
      };
      await kv.set(cacheKey, entry);

      context.resHeaders?.set('X-Cache', 'MISS');
      return {
        authorId: input.authorId,
        mode: 'router-client-v2',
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
    invalidate: bffAuthed.invalidate.handler(async ({ input }) => {
      await kv.delete(['s2-bff', 'dashboard', input.authorId]);
      return { invalidated: true, authorId: input.authorId };
    }),
    stats: bffAuthed.stats.handler(() => ({
      mode: 'router-client-v2',
      cacheHits,
      cacheMisses,
      internalHops,
    })),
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
      const webReq = req.source as Request;
      const { matched, response } = yield* Effect.promise(() =>
        openApiHandler.handle(webReq, { context: { headers: webReq.headers } })
      );
      if (matched) return HttpServerResponse.raw(response, { status: response.status });
      return HttpServerResponse.text('Not Found', { status: 404 });
    }),
  );

  const { handler, dispose: disposeHttp, ready } = HttpRouter.toWebHandler(
    RoutesLayer.pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  );
  await ready();

  return {
    handler,
    dispose: async () => {
      kv.close();
      await disposeHttp();
    },
  };
}
