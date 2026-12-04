import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';
import type { Principal } from '@netscript/service/auth';
import {
  type BenchRole,
  createS8Authenticator,
  createS8Authorizer,
  importHs256Key,
  signHs256Jwt,
  streamQueryTokenStorage,
} from './auth.ts';
import { createMemoryS8AuthRepository } from './adapters/memory-s-8-auth-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';

function resolveLogLevel(): 'debug' | 'info' | 'warning' | 'error' {
  const raw = (Deno.env.get('LOG_LEVEL') ??
    (Deno.env.get('APP_ENV') === 'production' ? 'warning' : 'info')).toLowerCase();
  if (raw === 'warn') return 'warning';
  if (raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error') {
    return raw;
  }
  return 'warning';
}

interface StreamSubscriber {
  readonly send: (frame: string) => void;
  readonly close: () => void;
}

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: 'text' });

  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
  const readerToken = Deno.env.get('READER_TOKEN') || 'tok-reader';
  const writerToken = Deno.env.get('WRITER_TOKEN') || 'tok-writer';
  const adminToken = Deno.env.get('ADMIN_TOKEN') || 'tok-admin';
  const authSecret = Deno.env.get('AUTH_SECRET') || 'wave2-s8-benchmark-secret';
  const hmacKey = await importHs256Key(authSecret);

  const revokedTokens = new Set<string>();
  const streamsByToken = new Map<string, Set<StreamSubscriber>>();
  const authCacheEnabled = Deno.env.get('AUTH_CACHE') === '1';
  let revokeCachedToken: ((token: string) => void) | undefined;
  let authorizedRequests = 0;
  let rejected401 = 0;
  let rejected403 = 0;
  let activeStreams = 0;
  let publishSeq = 0;

  const authenticator = createS8Authenticator({
    readerToken,
    writerToken,
    adminToken,
    hmacKey,
    revokedTokens,
    enableCache: authCacheEnabled,
    onRevokerReady: (fn) => {
      revokeCachedToken = fn;
    },
  });
  const authorizer = createS8Authorizer();
  const baseRouter = createRouter(createMemoryS8AuthRepository(), createRecordActivityPublisher());

  const app = createService(baseRouter, { name: 's8-auth', version: '1.0.0' })
    .use(async (c, next) => {
      const path = c.req.path;
      const queryToken = path === '/protected/stream' ? c.req.query('token') : undefined;
      await streamQueryTokenStorage.run(queryToken, async () => {
        await next();
      });

      if (c.res.status === 401) {
        rejected401 += 1;
        c.res = Response.json({ code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 });
      } else if (c.res.status === 403) {
        rejected403 += 1;
        c.res = Response.json({ code: 'FORBIDDEN', message: 'Forbidden' }, { status: 403 });
      } else if (path.startsWith('/protected') && c.res.status >= 200 && c.res.status < 400) {
        authorizedRequests += 1;
      }
    })
    .withHealth()
    .withAuthn({
      authenticator,
      protect: ['/protected'],
      allowAnonymous: ['/up', '/public', '/auth', '/stats', '/health'],
    })
    .withAuthz({
      authorizer,
    })
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('get', '/public/ping', (c) => c.json({ ok: true }, 200))
    .route('post', '/auth/issue', async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
      }
      const sub = typeof (body as { sub?: unknown })?.sub === 'string'
        ? (body as { sub: string }).sub
        : '';
      const role = (body as { role?: unknown })?.role;
      if (!sub || (role !== 'reader' && role !== 'writer' && role !== 'admin')) {
        return c.json(
          { code: 'VALIDATION_ERROR', message: 'sub and role (reader|writer|admin) are required' },
          400,
        );
      }
      const token = await signHs256Jwt(hmacKey, sub, role as BenchRole);
      return c.json({ token, sub, role }, 200);
    })
    .route('get', '/protected/chirps', (c) => {
      const principal = c.get('principal') as Principal;
      const role = String(principal.claims?.role ?? principal.roles[0] ?? 'reader');
      return c.json({
        principal: principal.subject,
        role,
        items: [{ id: 1, text: 'Chirp 1' }],
      }, 200);
    })
    .route('get', '/protected/admin', (c) => {
      const principal = c.get('principal') as Principal;
      return c.json({
        principal: principal.subject,
        role: 'admin',
        ok: true,
      }, 200);
    })
    .route('get', '/protected/stream', (c) => {
      const principal = c.get('principal') as Principal;
      const rawToken = String(principal.claims?.rawToken ?? '');
      const encoder = new TextEncoder();
      let subscriber: StreamSubscriber | undefined;
      let closed = false;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (subscriber) {
          const set = streamsByToken.get(rawToken);
          if (set) {
            set.delete(subscriber);
            if (set.size === 0) streamsByToken.delete(rawToken);
          }
          activeStreams = Math.max(0, activeStreams - 1);
          subscriber = undefined;
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(': connected\n\n'));
          subscriber = {
            send(frame: string) {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(frame));
              } catch {
                cleanup();
              }
            },
            close() {
              if (closed) return;
              cleanup();
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            },
          };
          let set = streamsByToken.get(rawToken);
          if (!set) {
            set = new Set();
            streamsByToken.set(rawToken, set);
          }
          set.add(subscriber);
          activeStreams += 1;

          c.req.raw.signal.addEventListener(
            'abort',
            () => {
              subscriber?.close();
            },
            { once: true },
          );
        },
        cancel() {
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        },
      });
    })
    .route('post', '/protected/publish', async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
      }
      const text = typeof (body as { text?: unknown })?.text === 'string'
        ? (body as { text: string }).text
        : '';
      if (!text) {
        return c.json({ code: 'VALIDATION_ERROR', message: 'text is required' }, 400);
      }
      const seq = ++publishSeq;
      const frame = `id: ${seq}\ndata: ${JSON.stringify({ seq, text })}\n\n`;
      for (const [token, subscribers] of [...streamsByToken.entries()]) {
        if (revokedTokens.has(token)) continue;
        for (const sub of [...subscribers]) {
          sub.send(frame);
        }
      }
      return c.json({ ok: true, seq }, 200);
    })
    .route('post', '/auth/revoke', async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
      }
      const token = typeof (body as { token?: unknown })?.token === 'string'
        ? (body as { token: string }).token
        : '';
      if (!token) {
        return c.json({ code: 'VALIDATION_ERROR', message: 'token is required' }, 400);
      }
      revokedTokens.add(token);
      revokeCachedToken?.(token);
      const subscribers = streamsByToken.get(token);
      if (subscribers) {
        for (const sub of [...subscribers]) {
          sub.close();
        }
      }
      return c.json({ revoked: true }, 200);
    })
    .route('get', '/stats', (c) =>
      c.json({
        authorizedRequests,
        rejected401,
        rejected403,
        activeStreams,
        revokedCount: revokedTokens.size,
      }, 200));

  await app.serve({ port, hostname: '0.0.0.0' });
}
