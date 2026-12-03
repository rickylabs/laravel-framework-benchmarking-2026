import { addRoute, createRouter, findRoute } from 'rou3';
import { createFastAuthenticator } from './auth.ts';
import {
  type ChirpDto,
  type ChirpsPageDto,
  type FeedPageDto,
  loadEnterpriseConfig,
  parseCreateChirpInput,
} from './contracts.ts';
import { createEnterprisePgRepo } from './db.ts';
import { tryOpenNativeBridge } from './ffi.ts';
import { createEnterpriseRedis } from './redis.ts';

const cfg = loadEnterpriseConfig();
const native = tryOpenNativeBridge(cfg.nativeLibPath);
const JSON_HDR = { 'content-type': 'application/json' } as const;
const UP_RES = new Response(
  JSON.stringify({ ok: true, service: cfg.serviceName, nativeFfi: native.enabled }),
  { status: 200, headers: JSON_HDR },
);

function jsonRes(body: unknown, status = 200, extra?: Record<string, string>): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
  return new Response(JSON.stringify(body), { status, headers });
}

function fastPath(rawUrl: string): string {
  const idx = rawUrl.indexOf('/', 8);
  if (idx === -1) return '/';
  const q = rawUrl.indexOf('?', idx);
  return q === -1 ? rawUrl.slice(idx) : rawUrl.slice(idx, q);
}

function parsePositiveIntQuery(rawUrl: string, key: string, fallback: number): number | null {
  const q = rawUrl.indexOf('?');
  if (q === -1) return fallback;
  const params = new URLSearchParams(rawUrl.slice(q + 1));
  const raw = params.get(key);
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function makeTraceId(): string {
  return crypto.randomUUID().replaceAll('-', '');
}

export async function startWorkerServer(reusePort: boolean) {
  const auth = createFastAuthenticator(cfg, native);
  const redis = await createEnterpriseRedis(cfg.redisUrl, (tok) => auth.markRevoked(tok));
  for (const h of await redis.getRevokedSetMembers()) auth.markRevoked(h);

  type Handler = (req: Request, params?: Record<string, string>) => Promise<Response> | Response;
  const router = createRouter<Handler>();
  let closeExtra: (() => Promise<void>) | null = null;

  addRoute(router, 'GET', '/up', () => UP_RES.clone());
  addRoute(router, 'GET', '/health', () => UP_RES.clone());

  if (cfg.serviceRole === 'bff') {
    const BFF_HDR = { 'content-type': 'application/json', 'X-Served-By': 'feed-bff' } as const;

    addRoute(router, 'GET', '/api/v1/feed', async (req) => {
      const page = parsePositiveIntQuery(req.url, 'page', 1);
      if (page === null) {
        return jsonRes({ code: 'VALIDATION_ERROR', message: 'Invalid page' }, 422, {
          'X-Served-By': 'feed-bff',
        });
      }
      const fwdHeaders: Record<string, string> = { accept: 'application/json' };
      const authHdr = req.headers.get('authorization');
      if (authHdr) fwdHeaders['authorization'] = authHdr;
      const tp = req.headers.get('traceparent');
      if (tp) fwdHeaders['traceparent'] = tp;

      const resp = await fetch(`${cfg.chirpsServiceUrl}/api/v1/chirps?page=${page}`, {
        headers: fwdHeaders,
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        return new Response(errBody, {
          status: resp.status,
          headers: { 'content-type': 'application/json', 'X-Served-By': 'feed-bff' },
        });
      }
      const xCache = resp.headers.get('x-cache');
      const hdrs: Record<string, string> = { ...BFF_HDR };
      if (xCache) hdrs['X-Cache'] = xCache;
      const rawJson = await resp.text();
      if (rawJson.endsWith('}')) {
        return new Response(`${rawJson.slice(0, -1)},"served_by":"feed-bff"}`, {
          status: 200,
          headers: hdrs,
        });
      }
      const upstream = JSON.parse(rawJson) as ChirpsPageDto;
      const out: FeedPageDto = { ...upstream, served_by: 'feed-bff' };
      return new Response(JSON.stringify(out), { status: 200, headers: hdrs });
    });

    addRoute(router, 'POST', '/api/v1/feed/chirps', async (req) => {
      const principal = auth.authenticateHeader(req.headers.get('authorization'));
      if (!principal) {
        await req.body?.cancel();
        return jsonRes({ code: 'UNAUTHORIZED', message: 'Missing or invalid token' }, 401, {
          'X-Served-By': 'feed-bff',
        });
      }
      if (!principal.canWrite) {
        await req.body?.cancel();
        return jsonRes({ code: 'FORBIDDEN', message: 'Writer role required' }, 403, {
          'X-Served-By': 'feed-bff',
        });
      }

      const rawText = await req.text();
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        return jsonRes({ code: 'VALIDATION_ERROR', message: 'Invalid JSON' }, 422, {
          'X-Served-By': 'feed-bff',
        });
      }
      const checked = parseCreateChirpInput(parsedJson);
      if (!checked.ok) {
        return jsonRes({ code: 'VALIDATION_ERROR', message: checked.message }, 422, {
          'X-Served-By': 'feed-bff',
        });
      }

      const fwdHeaders: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: req.headers.get('authorization')!,
      };
      const idem = req.headers.get('idempotency-key');
      if (idem) fwdHeaders['idempotency-key'] = idem;
      const tp = req.headers.get('traceparent');
      if (tp) fwdHeaders['traceparent'] = tp;

      const resp = await fetch(`${cfg.chirpsServiceUrl}/api/v1/chirps`, {
        method: 'POST',
        headers: fwdHeaders,
        body: rawText,
      });
      const respBytes = await resp.arrayBuffer();
      const extra: Record<string, string> = { 'content-type': 'application/json', 'X-Served-By': 'feed-bff' };
      const retryAfter = resp.headers.get('retry-after');
      if (retryAfter) extra['Retry-After'] = retryAfter;
      return new Response(respBytes, { status: resp.status, headers: extra });
    });
  } else {
    const repo = createEnterprisePgRepo(cfg.databaseUrl, cfg.dbMaxConnections);
    await repo.warmAuthorCache();
    for (const h of await repo.getRevokedHashes()) auth.markRevoked(h);

    addRoute(router, 'GET', '/api/v1/chirps', async (req) => {
      const page = parsePositiveIntQuery(req.url, 'page', 1);
      if (page === null) {
        return jsonRes({ code: 'VALIDATION_ERROR', message: 'Invalid page' }, 422);
      }
      const { gen, cached } = await redis.getFeedPageVersioned(page);
      if (cached !== null) {
        return new Response(cached, {
          status: 200,
          headers: { 'content-type': 'application/json', 'X-Cache': 'HIT' },
        });
      }
      const pageDto = await repo.getPage(page);
      if (!pageDto) {
        return jsonRes({ code: 'NOT_FOUND', message: `Page ${page} not found` }, 404);
      }
      const serialized = JSON.stringify(pageDto);
      await redis.setFeedPageVersioned(page, gen, serialized);
      return new Response(serialized, {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Cache': 'MISS' },
      });
    });

    addRoute(router, 'GET', '/api/v1/chirps/:id', async (_req, params) => {
      const id = Number(params?.id);
      if (!Number.isSafeInteger(id) || id < 1 || id > 2_147_483_647) {
        return jsonRes({ code: 'NOT_FOUND', message: 'Chirp not found' }, 404);
      }
      const { gen, cached } = await redis.getChirpVersioned(id);
      if (cached !== null) {
        return new Response(cached, {
          status: 200,
          headers: { 'content-type': 'application/json', 'X-Cache': 'HIT' },
        });
      }
      const dto = await repo.getById(id);
      if (!dto) {
        return jsonRes({ code: 'NOT_FOUND', message: `Chirp ${id} not found` }, 404);
      }
      const serialized = JSON.stringify(dto);
      await redis.setChirpVersioned(id, gen, serialized);
      return new Response(serialized, {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Cache': 'MISS' },
      });
    });

    addRoute(router, 'POST', '/api/v1/chirps', async (req) => {
      const principal = auth.authenticateHeader(req.headers.get('authorization'));
      if (!principal) {
        await req.body?.cancel();
        return jsonRes({ code: 'UNAUTHORIZED', message: 'Missing or invalid token' }, 401);
      }
      if (!principal.canWrite) {
        await req.body?.cancel();
        return jsonRes({ code: 'FORBIDDEN', message: 'Writer role required' }, 403);
      }

      let rawBody: unknown;
      try {
        rawBody = await req.json();
      } catch {
        return jsonRes({ code: 'VALIDATION_ERROR', message: 'Invalid JSON' }, 422);
      }
      const checked = parseCreateChirpInput(rawBody);
      if (!checked.ok) {
        return jsonRes({ code: 'VALIDATION_ERROR', message: checked.message }, 422);
      }

      const idemKey = req.headers.get('idempotency-key')?.trim() || undefined;
      const reqHash = idemKey ? `${checked.authorId}:${checked.trimmedText}` : '';
      if (idemKey) {
        const existing = await repo.checkIdempotencyFast(principal.subject, idemKey);
        if (existing) {
          if (existing.requestHash !== reqHash) {
            return jsonRes({ code: 'IDEMPOTENCY_CONFLICT', message: 'Payload mismatch' }, 409);
          }
          return new Response(existing.responseJson, { status: 200, headers: JSON_HDR });
        }
      }

      const quotaMember = `${Date.now()}-${crypto.randomUUID()}`;
      const quota = await redis.consumeQuota(
        principal.subject,
        cfg.quotaMaxRequests,
        cfg.quotaWindowMs,
        quotaMember,
      );
      if (!quota.allowed) {
        const retryAfter = Math.max(1, Math.ceil((quota.resetAt - Date.now()) / 1000));
        return jsonRes(
          { code: 'RATE_LIMITED', message: 'Quota exceeded' },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }

      const traceparent = req.headers.get('traceparent') ?? `00-${makeTraceId()}-0000000000000001-01`;
      const traceId = traceparent.split('-')[1] || makeTraceId();

      let txRes: Awaited<ReturnType<typeof repo.createChirpTx>>;
      try {
        txRes = await repo.createChirpTx({
          text: checked.trimmedText,
          authorId: checked.authorId,
          principal: principal.subject,
          idempotencyKey: idemKey,
          reqHash,
          traceId,
          traceparent,
        });
      } catch (err) {
        await redis.releaseQuota(principal.subject, quotaMember).catch(() => {});
        throw err;
      }

      if (txRes.kind === 'invalid_author') {
        await redis.releaseQuota(principal.subject, quotaMember).catch(() => {});
        return jsonRes({ code: 'VALIDATION_ERROR', message: 'Invalid authorId' }, 422);
      }
      if (txRes.kind === 'conflict') {
        await redis.releaseQuota(principal.subject, quotaMember).catch(() => {});
        return jsonRes({ code: 'IDEMPOTENCY_CONFLICT', message: 'Payload mismatch' }, 409);
      }
      if (txRes.kind === 'replay') {
        await redis.releaseQuota(principal.subject, quotaMember).catch(() => {});
        return new Response(txRes.responseJson, { status: 200, headers: JSON_HDR });
      }

      await Promise.all([
        redis.invalidateChirpAndFeed(txRes.dto.id),
        redis.publishStreamSeq(txRes.seq),
      ]);
      return new Response(txRes.serialized, { status: 201, headers: JSON_HDR });
    });

    // Optional native FFI sanity check endpoint for deno compile & cluster probes
    addRoute(router, 'GET', '/api/v1/native-probe', async () => {
      const digest = native.enabled ? await native.fnv1aAsync(10_000) : 0;
      const dtoProbe: ChirpDto | null = null;
      void dtoProbe;
      return jsonRes({ nativeEnabled: native.enabled, ffiNoopOk: native.ffiNoopOk, digest });
    });

    closeExtra = async () => {
      await repo.close();
    };
  }

  const serveOpts: Deno.ServeTcpOptions & { reusePort?: boolean } = {
    port: cfg.port,
    hostname: '0.0.0.0',
    onListen: () => {},
  };
  if (reusePort) serveOpts.reusePort = true;

  const server = Deno.serve(serveOpts, (req) => {
    const path = fastPath(req.url);
    const match = findRoute(router, req.method, path);
    if (!match) return jsonRes({ code: 'NOT_FOUND', message: 'Not found' }, 404);
    return match.data(req, match.params);
  });

  return async () => {
    await server.shutdown();
    if (closeExtra) await closeExtra();
    await redis.close();
    native.close();
  };
}

// Automatically start when launched as a Web Worker isolate
if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined') {
  await startWorkerServer(true);
  (self as unknown as { postMessage: (v: unknown) => void }).postMessage({ ready: true });
}
