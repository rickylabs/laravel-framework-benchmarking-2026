import { configureLogging } from '@netscript/logger';
import { cacheQuery, setCacheProvider } from '@netscript/sdk/cache';
import { createServiceClient, defineSdkClientContribution } from '@netscript/sdk/client';
import {
  captureInProcessRootSnapshot,
  createInProcessServiceClient,
} from '@netscript/sdk/in-process';
import { createService } from '@netscript/service';
import { InternalBffContractV1 } from '@wave2-chirper/contracts';
import { createInternalBffService, parseBearerToken, resolveTraceContext } from './internal.ts';
import { createMemoryS2BffRepository } from './adapters/memory-s-2-bff-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';

type BffMode = 'in-process' | 'http';

interface DashboardCacheEntry {
  readonly authorId: number;
  readonly authorStats: {
    readonly authorId: number;
    readonly username: string;
    readonly chirpCount: number;
    readonly followersCount: number;
    readonly likesTotal: number;
  };
  readonly feed: readonly {
    readonly id: number;
    readonly text: string;
    readonly authorId: number;
  }[];
  readonly unreadCount: number;
}

function resolveLogLevel(): 'debug' | 'info' | 'warning' | 'error' {
  const raw = (Deno.env.get('LOG_LEVEL') ??
    (Deno.env.get('APP_ENV') === 'production' ? 'warning' : 'info')).toLowerCase();
  if (raw === 'warn') return 'warning';
  if (raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error') {
    return raw;
  }
  return 'warning';
}

const authBearerContribution = defineSdkClientContribution<{ authorization: string }>()({
  protocol: { family: 'netscript.sdk-client', major: 1 },
  id: 's2-bff:bearer-forwarding',
  context: { authorization: 'required' },
  headerKeys: ['authorization'],
  responseCache: { mode: 'direct-only' },
  prepare: ({ context }) => ({ headers: { authorization: context.authorization } }),
});

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: 'text' });
  setCacheProvider(cacheQuery);

  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
  const bffMode: BffMode = Deno.env.get('BFF_MODE') === 'http' ? 'http' : 'in-process';
  const tokens = {
    reader: Deno.env.get('READER_TOKEN') || 'tok-reader',
    writer: Deno.env.get('WRITER_TOKEN') || 'tok-writer',
    admin: Deno.env.get('ADMIN_TOKEN') || 'tok-admin',
  } as const;
  const validTokens = new Set<string>([tokens.reader, tokens.writer, tokens.admin]);

  const kv = await Deno.openKv(':memory:');
  const inProcessInternal = await createInternalBffService(tokens).start();
  const httpInternal = bffMode === 'http'
    ? await createInternalBffService(tokens).serve({
      port: 0,
      hostname: '127.0.0.1',
      exitOnSignal: false,
    })
    : undefined;

  captureInProcessRootSnapshot();

  const internalClient = bffMode === 'http' && httpInternal
    ? createServiceClient({
      contract: InternalBffContractV1,
      serviceName: 's2-internal',
      routerName: 'internal',
      resolveServiceUrl: () => `http://127.0.0.1:${httpInternal.addr.port}`,
      contributions: [authBearerContribution] as const,
    })
    : createInProcessServiceClient({
      contract: InternalBffContractV1,
      serviceName: 's2-internal',
      routerName: 'internal',
      app: inProcessInternal.app,
      contributions: [authBearerContribution] as const,
    });

  let cacheHits = 0;
  let cacheMisses = 0;
  let internalHops = 0;

  const fetchThreeHops = async (authorization: string, authorId: number, traceparent: string) => {
    const reqCtx = {
      context: {
        authorization,
        traceHeaders: { traceparent },
      },
    };
    const [feedRes, statsRes, unreadRes] = await Promise.all([
      internalClient.feed({ authorId }, reqCtx),
      internalClient.authorStats({ id: authorId }, reqCtx),
      internalClient.notificationsUnread({ authorId }, reqCtx),
    ]);
    internalHops += 3;
    return { feedRes, statsRes, unreadRes };
  };

  const baseRouter = createRouter(createMemoryS2BffRepository(), createRecordActivityPublisher());

  const bffService = createService(baseRouter, { name: 's2-bff', version: '1.0.0' })
    .withHealth()
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('get', '/internal/*', (c) => inProcessInternal.app.fetch(c.req.raw))
    .route('get', '/bff/dashboard', async (c) => {
      const authHeader = c.req.header('authorization');
      const token = parseBearerToken(authHeader);
      if (!token || !validTokens.has(token) || !authHeader) {
        return c.json({ code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' }, 401);
      }

      const rawAuthorId = c.req.query('authorId') ?? '';
      const authorId = Number(rawAuthorId);
      if (!Number.isInteger(authorId) || authorId < 1 || authorId > 10) {
        return c.json(
          { code: 'VALIDATION_ERROR', message: 'authorId must be an integer between 1 and 10' },
          400,
        );
      }

      const { traceparent, traceId } = resolveTraceContext(c.req.header('traceparent'));
      const cacheControl = c.req.header('cache-control') ?? '';
      const bypassCache = c.req.query('bypassCache') === '1' ||
        /\bno-cache\b/i.test(cacheControl);

      if (bypassCache) {
        const { feedRes, statsRes, unreadRes } = await fetchThreeHops(
          authHeader,
          authorId,
          traceparent,
        );
        c.header('X-Cache', 'BYPASS');
        return c.json({
          authorId,
          mode: bffMode,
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
        }, 200);
      }

      const cacheKey = ['s2-bff', 'dashboard', authorId] as const;
      const existing = await kv.get<DashboardCacheEntry>(cacheKey);
      if (existing.value) {
        cacheHits += 1;
        c.header('X-Cache', 'HIT');
        return c.json({
          authorId,
          mode: bffMode,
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
        }, 200);
      }

      const { feedRes, statsRes, unreadRes } = await fetchThreeHops(
        authHeader,
        authorId,
        traceparent,
      );
      cacheMisses += 1;
      const entry: DashboardCacheEntry = {
        authorId,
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

      c.header('X-Cache', 'MISS');
      return c.json({
        authorId,
        mode: bffMode,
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
      }, 200);
    })
    .route('post', '/bff/invalidate', async (c) => {
      const token = parseBearerToken(c.req.header('authorization'));
      if (!token || !validTokens.has(token)) {
        return c.json({ code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' }, 401);
      }
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
      }
      const authorId = Number((body as { authorId?: unknown })?.authorId);
      if (!Number.isInteger(authorId) || authorId < 1 || authorId > 10) {
        return c.json(
          { code: 'VALIDATION_ERROR', message: 'authorId must be an integer between 1 and 10' },
          400,
        );
      }
      await kv.delete(['s2-bff', 'dashboard', authorId]);
      return c.json({ invalidated: true, authorId }, 200);
    })
    .route('get', '/stats', (c) =>
      c.json({
        mode: bffMode,
        cacheHits,
        cacheMisses,
        internalHops,
      }, 200))
    .onShutdown(async () => {
      kv.close();
      await inProcessInternal.stop();
      if (httpInternal) {
        await httpInternal.stop();
      }
    });

  await bffService.serve({ port, hostname: '0.0.0.0' });
}
