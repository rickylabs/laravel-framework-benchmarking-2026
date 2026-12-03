import { Buffer } from 'node:buffer';
import { addRoute, createRouter, findRoute } from 'rou3';
import Type from 'typebox';
import { Compile } from 'typebox/compile';
import { z } from 'zod';
import { openNativeLib } from './lib/ffi-wrapper.ts';
import { openWasmModule } from './lib/wasm-wrapper.ts';
import {
  type EchoValidateInput,
  signJwtHs256NodeCrypto,
  validateEchoFast,
  verifyJwtHs256NodeCrypto,
  verifyWebhookHmacNodeCrypto,
  verifyWebhookHmacWebCryptoCached,
} from './lib/pure-ts-fast.ts';
import { createCpuRunner } from './lib/cpu-workers.ts';
import { startSseServer } from './lib/sse-runners.ts';
import { createS9Repo, ensurePgSeeded } from './lib/pg-repos.ts';

const SUBSYSTEM = Deno.env.get('SUBSYSTEM') ?? 's8';
const IMPL = Deno.env.get('IMPL') ?? 'pure-ts';
const PORT = Number(Deno.env.get('PORT') ?? '8000');
const SO_PATH = Deno.env.get('SO_PATH') ?? '/app/libspike_native.so';
const WASM_PATH = Deno.env.get('WASM_PATH') ?? '/app/spike_wasm.wasm';

const JSON_HDR = { 'content-type': 'application/json' } as const;
const UP_OK = new Response('{"ok":true}', { status: 200, headers: JSON_HDR });
const enc = new TextEncoder();

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HDR });
}

function fastPath(rawUrl: string): string {
  const idx = rawUrl.indexOf('/', 8);
  if (idx === -1) return '/';
  const q = rawUrl.indexOf('?', idx);
  return q === -1 ? rawUrl.slice(idx) : rawUrl.slice(idx, q);
}

const needNative = IMPL.includes('ffi');
const needWasm = IMPL.includes('wasm') && SUBSYSTEM !== 's5';
const native = needNative ? openNativeLib(SO_PATH) : null;
const wasm = needWasm ? await openWasmModule(WASM_PATH) : null;

// S7 runs its own HTTP/TCP/Tokio hub directly on PORT
if (SUBSYSTEM === 's7') {
  const stopS7 = await startSseServer(IMPL, PORT, native);
  const shutdown = async () => {
    await stopS7();
    native?.close();
    Deno.exit(0);
  };
  Deno.addSignalListener('SIGTERM', shutdown);
  Deno.addSignalListener('SIGINT', shutdown);
  console.log(JSON.stringify({ ready: true, subsystem: SUBSYSTEM, impl: IMPL, port: PORT }));
  // Keep main alive cleanly
  await new Promise(() => {});
}

// Non-S7 HTTP routes
type RouteHandler = (req: Request, params?: Record<string, string>) => Promise<Response> | Response;
const router = createRouter<RouteHandler>();

let cleanupHook: (() => Promise<void>) | null = null;

if (SUBSYSTEM === 's5') {
  const poolSize = Number(Deno.env.get('WORKER_POOL_SIZE') ?? '4');
  const cpuRunner = await createCpuRunner(IMPL, poolSize, native, WASM_PATH);
  let cpuCompleted = 0;
  let ioCompleted = 0;

  addRoute(router, 'GET', '/up', () => UP_OK.clone());
  addRoute(router, 'POST', '/jobs/cpu', async (req) => {
    const body = (await req.json().catch(() => ({}))) as { iterations?: number };
    const iterations = Math.max(1, Math.min(200_000_000, Math.trunc(Number(body.iterations ?? 2_000_000))));
    const digest = await cpuRunner.runCpu(iterations);
    cpuCompleted++;
    return jsonRes({ ok: true, digest });
  });
  addRoute(router, 'POST', '/jobs/io', async (req) => {
    const body = (await req.json().catch(() => ({}))) as { delayMs?: number };
    const delayMs = Math.max(0, Math.min(60_000, Number(body.delayMs ?? 10)));
    await new Promise((r) => setTimeout(r, delayMs));
    ioCompleted++;
    return jsonRes({ ok: true, delayMs });
  });
  addRoute(router, 'GET', '/stats', () =>
    jsonRes({
      cpuCompleted,
      ioCompleted,
      activeWorkers: cpuRunner.activeWorkers,
      workerMode: cpuRunner.mode,
    }));
  cleanupHook = async () => {
    cpuRunner.close();
  };
} else if (SUBSYSTEM === 's6') {
  const secret = Deno.env.get('WEBHOOK_SECRET') ?? 'wave3-webhook-secret';
  const secretBytes = enc.encode(secret);
  const cachedHmacKey = await crypto.subtle.importKey(
    'raw',
    secretBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const seenIds = new Map<string, number>();
  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;

  addRoute(router, 'GET', '/up', () => UP_OK.clone());
  addRoute(router, 'GET', '/stats', () => jsonRes({ accepted, rejected, duplicates, impl: IMPL }));
  addRoute(router, 'POST', '/webhooks/ingest', async (req) => {
    const sigHdr = req.headers.get('x-signature-256') ?? '';
    const tsHdr = req.headers.get('x-timestamp') ?? '';
    const dlvId = req.headers.get('x-delivery-id') ?? '';
    const ts = Number.parseInt(tsHdr, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 120) {
      await req.body?.cancel();
      rejected++;
      return jsonRes({ error: 'stale_timestamp' }, 401);
    }
    const bodyBytes = new Uint8Array(await req.arrayBuffer());
    let ok = false;
    if (IMPL === 'pure-ts-webcrypto-cached') {
      ok = await verifyWebhookHmacWebCryptoCached(cachedHmacKey, bodyBytes, sigHdr);
    } else if (IMPL === 'pure-ts-nodecrypto') {
      ok = verifyWebhookHmacNodeCrypto(secretBytes, bodyBytes, sigHdr);
    } else if (IMPL === 'rust-wasm') {
      const sigAsciiBytes = enc.encode(sigHdr);
      ok = sigAsciiBytes.byteLength >= 64 && wasm!.hmacSha256Verify(secretBytes, bodyBytes, sigAsciiBytes);
    } else if (IMPL === 'rust-ffi') {
      const sigAsciiBytes = enc.encode(sigHdr);
      ok = sigAsciiBytes.byteLength >= 64 && native!.hmacSha256Verify(secretBytes, bodyBytes, sigAsciiBytes);
    } else {
      throw new Error(`Unknown S6 IMPL: ${IMPL}`);
    }
    if (!ok) {
      rejected++;
      return jsonRes({ error: 'invalid_signature' }, 401);
    }
    const isDup = dlvId.length > 0 && seenIds.has(dlvId);
    if (isDup) {
      duplicates++;
    } else {
      accepted++;
      if (dlvId.length > 0) {
        if (seenIds.size >= 10_000) {
          const oldest = seenIds.keys().next().value;
          if (oldest !== undefined) seenIds.delete(oldest);
        }
        seenIds.set(dlvId, nowSec);
      }
    }
    return jsonRes({ accepted: true, duplicate: isDup }, 202);
  });
} else if (SUBSYSTEM === 's8') {
  const jwtSecret = Deno.env.get('JWT_SECRET') ?? 'wave2-s8-jwt-secret-key-bench-2026';
  const jwtKeyBytes = enc.encode(jwtSecret);
  const cachedJwtKey = await crypto.subtle.importKey(
    'raw',
    jwtKeyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  interface AuthIdentity {
    sub: string;
    role: 'reader' | 'writer' | 'admin';
    exp?: number;
  }
  interface AuthSseSub {
    token: string;
    push: (b: Uint8Array) => void;
    close: () => void;
  }

  const revoked = new Set<string>();
  const lruCache = new Map<string, AuthIdentity>();
  const subsByToken = new Map<string, Set<AuthSseSub>>();
  let activeStreams = 0;
  let authorizedRequests = 0;
  let rejected401 = 0;
  let rejected403 = 0;
  let seq = 0;
  const CONNECTED = enc.encode(': connected\n\n');

  const verifyWebCrypto = async (token: string, nowSec: number): Promise<AuthIdentity | null> => {
    const dot1 = token.indexOf('.');
    if (dot1 <= 0) return null;
    const dot2 = token.indexOf('.', dot1 + 1);
    if (dot2 <= dot1 + 1 || dot2 + 1 >= token.length) return null;
    if (token.indexOf('.', dot2 + 1) !== -1) return null;
    const sigBytes = Buffer.from(token.slice(dot2 + 1), 'base64url');
    if (sigBytes.length !== 32) return null;
    const signingInput = enc.encode(token.slice(0, dot2));
    const ok = await crypto.subtle.verify('HMAC', cachedJwtKey, sigBytes, signingInput);
    if (!ok) return null;
    try {
      const hdr = JSON.parse(Buffer.from(token.slice(0, dot1), 'base64url').toString('utf8')) as {
        alg?: string;
      };
      if (hdr.alg !== 'HS256') return null;
      const pay = JSON.parse(Buffer.from(token.slice(dot1 + 1, dot2), 'base64url').toString('utf8')) as {
        sub?: unknown;
        role?: unknown;
        exp?: unknown;
      };
      if (typeof pay.sub !== 'string' || !pay.sub) return null;
      if (pay.role !== 'reader' && pay.role !== 'writer' && pay.role !== 'admin') return null;
      if (typeof pay.exp === 'number' && pay.exp < nowSec) return null;
      return { sub: pay.sub, role: pay.role };
    } catch {
      return null;
    }
  };

  const STATIC_TOKENS = new Map<string, AuthIdentity>([
    ['tok-reader', { sub: 'usr-reader', role: 'reader' }],
    ['tok-writer', { sub: 'usr-writer', role: 'writer' }],
    ['tok-admin', { sub: 'usr-admin', role: 'admin' }],
  ]);

  const authenticate = async (token: string | null): Promise<AuthIdentity | null> => {
    if (!token || revoked.has(token)) return null;
    const stat = STATIC_TOKENS.get(token);
    if (stat) return stat;
    const nowSec = Math.floor(Date.now() / 1000);
    if (IMPL === 'pure-ts-cached') {
      const cached = lruCache.get(token);
      if (cached) return cached;
      const verified = verifyJwtHs256NodeCrypto(jwtKeyBytes, token, nowSec);
      if (verified) {
        if (lruCache.size >= 4096) {
          const oldest = lruCache.keys().next().value;
          if (oldest !== undefined) lruCache.delete(oldest);
        }
        lruCache.set(token, verified);
      }
      return verified;
    }
    if (IMPL === 'pure-ts-uncached-nodecrypto') {
      return verifyJwtHs256NodeCrypto(jwtKeyBytes, token, nowSec);
    }
    if (IMPL === 'pure-ts-uncached-webcrypto') {
      return await verifyWebCrypto(token, nowSec);
    }
    if (IMPL === 'rust-wasm-uncached') {
      return wasm!.jwtHs256Verify(jwtKeyBytes, token, nowSec);
    }
    if (IMPL === 'rust-ffi-uncached') {
      return native!.jwtHs256Verify(jwtKeyBytes, token, nowSec);
    }
    throw new Error(`Unknown S8 IMPL: ${IMPL}`);
  };

  const getBearer = (req: Request, allowQuery = false): string | null => {
    const auth = req.headers.get('authorization');
    if (auth) {
      if (auth.startsWith('Bearer ') || auth.startsWith('bearer ')) return auth.slice(7).trim();
    }
    if (allowQuery) {
      const u = new URL(req.url);
      return u.searchParams.get('token')?.trim() || null;
    }
    return null;
  };

  addRoute(router, 'GET', '/up', () => UP_OK.clone());
  addRoute(router, 'GET', '/public/ping', () => new Response('{"ok":true}', { status: 200, headers: JSON_HDR }));
  addRoute(router, 'GET', '/stats', () =>
    jsonRes({
      authorizedRequests,
      rejected401,
      rejected403,
      activeStreams,
      revokedCount: revoked.size,
      impl: IMPL,
    }));
  addRoute(router, 'POST', '/auth/issue', async (req) => {
    const body = (await req.json().catch(() => ({}))) as {
      sub?: string;
      role?: 'reader' | 'writer' | 'admin';
    };
    const sub = body.sub || 'usr-bench';
    const role = body.role === 'admin' || body.role === 'writer' ? body.role : 'reader';
    const token = signJwtHs256NodeCrypto(jwtKeyBytes, sub, role);
    return jsonRes({ token });
  });
  addRoute(router, 'POST', '/auth/revoke', async (req) => {
    const body = (await req.json().catch(() => ({}))) as { token?: string };
    const tok = body.token?.trim();
    if (!tok) return jsonRes({ error: 'missing_token' }, 400);
    revoked.add(tok);
    lruCache.delete(tok);
    const set = subsByToken.get(tok);
    if (set) {
      subsByToken.delete(tok);
      for (const sub of set) {
        activeStreams = Math.max(0, activeStreams - 1);
        sub.close();
      }
    }
    return jsonRes({ ok: true });
  });
  addRoute(router, 'GET', '/protected/chirps', async (req) => {
    const id = await authenticate(getBearer(req));
    if (!id) {
      rejected401++;
      return jsonRes({ code: 'UNAUTHORIZED' }, 401);
    }
    authorizedRequests++;
    return jsonRes({ ok: true, sub: id.sub, role: id.role, items: [] });
  });
  addRoute(router, 'GET', '/protected/admin', async (req) => {
    const id = await authenticate(getBearer(req));
    if (!id) {
      rejected401++;
      return jsonRes({ code: 'UNAUTHORIZED' }, 401);
    }
    if (id.role !== 'admin') {
      rejected403++;
      return jsonRes({ code: 'FORBIDDEN' }, 403);
    }
    authorizedRequests++;
    return jsonRes({ ok: true, admin: true, sub: id.sub });
  });
  addRoute(router, 'POST', '/protected/publish', async (req) => {
    const id = await authenticate(getBearer(req));
    if (!id) {
      rejected401++;
      return jsonRes({ code: 'UNAUTHORIZED' }, 401);
    }
    if (id.role !== 'writer' && id.role !== 'admin') {
      rejected403++;
      return jsonRes({ code: 'FORBIDDEN' }, 403);
    }
    authorizedRequests++;
    const body = (await req.json().catch(() => ({}))) as { text?: string };
    const nextSeq = ++seq;
    const frame = enc.encode(
      `id: ${nextSeq}\ndata: ${JSON.stringify({ seq: nextSeq, text: body.text ?? '' })}\n\n`,
    );
    for (const set of subsByToken.values()) {
      for (const sub of set) sub.push(frame);
    }
    return jsonRes({ ok: true, seq: nextSeq });
  });
  addRoute(router, 'GET', '/protected/stream', async (req) => {
    const tok = getBearer(req, true);
    const id = await authenticate(tok);
    if (!id || !tok) {
      rejected401++;
      return jsonRes({ code: 'UNAUTHORIZED' }, 401);
    }
    authorizedRequests++;
    let closed = false;
    let active: AuthSseSub | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(CONNECTED);
        const sub: AuthSseSub = {
          token: tok,
          push(b) {
            if (closed) return;
            try {
              controller.enqueue(b);
            } catch {
              sub.close();
            }
          },
          close() {
            if (closed) return;
            closed = true;
            if (active) {
              const set = subsByToken.get(tok);
              if (set?.delete(active)) {
                activeStreams = Math.max(0, activeStreams - 1);
                if (set.size === 0) subsByToken.delete(tok);
              }
              active = null;
            }
            try {
              controller.close();
            } catch {
              // ignore
            }
          },
        };
        active = sub;
        let set = subsByToken.get(tok);
        if (!set) {
          set = new Set();
          subsByToken.set(tok, set);
        }
        set.add(sub);
        activeStreams++;
      },
      cancel() {
        active?.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
    });
  });
} else if (SUBSYSTEM === 's9') {
  const pgUrl = Deno.env.get('DATABASE_URL') ?? 'postgres://bench:bench@pg:5432/bench';
  if (Deno.env.get('SKIP_MIGRATE') !== '1') {
    await ensurePgSeeded(pgUrl);
  }
  const poolSize = Number(Deno.env.get('DB_POOL_SIZE') ?? '20');
  const repo = createS9Repo(IMPL, pgUrl, poolSize, native);

  const rawOrStr = (data: Uint8Array | string | null, notFoundStatus = 404): Response => {
    if (data === null) return jsonRes({ error: 'not_found' }, notFoundStatus);
    return new Response(data as BodyInit, { status: 200, headers: JSON_HDR });
  };

  addRoute(router, 'GET', '/up', () => UP_OK.clone());
  addRoute(router, 'GET', '/orm/pk/:id', async (_req, params) => {
    const id = Number(params?.id);
    if (!Number.isInteger(id) || id < 1) return jsonRes({ error: 'not_found' }, 404);
    return rawOrStr(await repo.getPkJson(id), 404);
  });
  addRoute(router, 'GET', '/orm/page', async (req) => {
    const u = new URL(req.url);
    const page = Math.max(1, Number.parseInt(u.searchParams.get('page') ?? '1', 10) || 1);
    const perPage = Math.max(1, Math.min(200, Number.parseInt(u.searchParams.get('perPage') ?? '50', 10) || 50));
    return rawOrStr(await repo.getPageJson(page, perPage));
  });
  addRoute(router, 'GET', '/orm/jsonb', async (req) => {
    const u = new URL(req.url);
    const category = u.searchParams.get('category') ?? 'tech';
    const minPriority = Number.parseInt(u.searchParams.get('minPriority') ?? '1', 10) || 0;
    const limit = Math.max(1, Math.min(200, Number.parseInt(u.searchParams.get('limit') ?? '50', 10) || 50));
    return rawOrStr(await repo.findJsonbJson(category, minPriority, limit));
  });
  addRoute(router, 'POST', '/orm/bulk', async (req) => {
    const body = (await req.json().catch(() => ({}))) as { count?: number };
    const count = Math.max(1, Math.min(10_000, Math.trunc(Number(body.count ?? 100))));
    const inserted = await repo.bulkInsert(count);
    return jsonRes({ inserted }, 201);
  });
  addRoute(router, 'POST', '/orm/lock/:id', async (_req, params) => {
    const id = Number(params?.id);
    if (!Number.isInteger(id) || id < 1) return jsonRes({ error: 'not_found' }, 404);
    return rawOrStr(await repo.lockIncrementJson(id), 404);
  });
  cleanupHook = async () => {
    await repo.close();
  };
} else if (SUBSYSTEM === 's10') {
  const EchoSchemaZod = z.object({
    requestId: z.string().min(1),
    author: z.object({
      id: z.number().int().min(1),
      username: z.string().min(1),
      verified: z.boolean(),
    }),
    items: z.array(
      z.object({
        id: z.number().int().min(1),
        text: z.string().min(1).max(1000),
        tags: z.array(z.string()),
        metrics: z.object({
          likes: z.number().int().min(0),
          reposts: z.number().int().min(0),
        }),
        nested: z.object({
          region: z.enum(['us', 'eu', 'apac']),
          flags: z.array(z.boolean()),
        }),
      }),
    ).min(1).max(5000),
  });

  const EchoSchemaTB = Type.Object({
    requestId: Type.String({ minLength: 1 }),
    author: Type.Object({
      id: Type.Integer({ minimum: 1 }),
      username: Type.String({ minLength: 1 }),
      verified: Type.Boolean(),
    }),
    items: Type.Array(
      Type.Object({
        id: Type.Integer({ minimum: 1 }),
        text: Type.String({ minLength: 1, maxLength: 1000 }),
        tags: Type.Array(Type.String()),
        metrics: Type.Object({
          likes: Type.Integer({ minimum: 0 }),
          reposts: Type.Integer({ minimum: 0 }),
        }),
        nested: Type.Object({
          region: Type.Union([Type.Literal('us'), Type.Literal('eu'), Type.Literal('apac')]),
          flags: Type.Array(Type.Boolean()),
        }),
      }),
      { minItems: 1, maxItems: 5000 },
    ),
  });
  const checkTB = Compile(EchoSchemaTB);

  const computeChecksum = (data: EchoValidateInput): number => {
    let sum = 0;
    const items = data.items;
    for (let i = 0; i < items.length; i++) {
      sum += items[i].id + items[i].metrics.likes;
    }
    return sum;
  };

  addRoute(router, 'GET', '/up', () => UP_OK.clone());
  addRoute(router, 'POST', '/echo/validate', async (req) => {
    if (IMPL === 'rust-ffi') {
      const bytes = new Uint8Array(await req.arrayBuffer());
      const out = native!.validateEchoJson(bytes);
      if (!out.ok) return jsonRes({ ok: false, code: out.code }, 400);
      return new Response(out.responseBytes as BodyInit, { status: 200, headers: JSON_HDR });
    }
    if (IMPL === 'rust-wasm') {
      const bytes = new Uint8Array(await req.arrayBuffer());
      const out = wasm!.validateEchoJson(bytes);
      if (!out.ok) return jsonRes({ ok: false, code: out.code }, 400);
      return new Response(out.responseBytes as BodyInit, { status: 200, headers: JSON_HDR });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return jsonRes({ ok: false, code: 'INVALID_JSON' }, 400);
    }

    let data: EchoValidateInput | null = null;
    if (IMPL === 'pure-ts-zod4') {
      const parsed = EchoSchemaZod.safeParse(raw);
      if (parsed.success) data = parsed.data;
    } else if (IMPL === 'pure-ts-typebox') {
      if (checkTB.Check(raw)) data = raw as EchoValidateInput;
    } else if (IMPL === 'pure-ts-handcompiled') {
      data = validateEchoFast(raw);
    } else {
      throw new Error(`Unknown S10 IMPL: ${IMPL}`);
    }

    if (!data) return jsonRes({ ok: false, code: 'VALIDATION_ERROR' }, 400);
    return jsonRes({
      ok: true,
      count: data.items.length,
      checksum: computeChecksum(data),
      data,
    });
  });
} else {
  throw new Error(`Unknown SUBSYSTEM: ${SUBSYSTEM}`);
}

const server = Deno.serve({ port: PORT, hostname: '0.0.0.0', onListen: () => {} }, (req) => {
  const path = fastPath(req.url);
  const match = findRoute(router, req.method, path);
  if (!match) return jsonRes({ error: 'not_found' }, 404);
  return match.data(req, match.params);
});

const shutdown = async () => {
  await server.shutdown();
  if (cleanupHook) await cleanupHook();
  native?.close();
  Deno.exit(0);
};
Deno.addSignalListener('SIGTERM', shutdown);
Deno.addSignalListener('SIGINT', shutdown);

console.log(JSON.stringify({ ready: true, subsystem: SUBSYSTEM, impl: IMPL, port: PORT }));
