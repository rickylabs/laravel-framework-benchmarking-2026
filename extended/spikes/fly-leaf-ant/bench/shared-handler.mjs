// Shared benchmark logic for all 6 runtime targets (ESM, zero runtime-specific imports)
// Implements identical:
// - /up, /public/ping
// - /auth/issue, /protected/chirps (WebCrypto HS256 JWT + RBAC + GCRA rate limit), /protected/admin
// - /echo/validate?mode=std|zod (200B & 10KB nested JSON validation)
// - /webhooks/hmac (WebCrypto HMAC-SHA256 cached key + replay window + idempotency Map)
// - /sse & /sse/publish (live ReadableStream SSE fan-out)

const enc = new TextEncoder();
const dec = new TextDecoder();
const JSON_HDR = { 'content-type': 'application/json' };

function b64urlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBytes(hex) {
  const len = hex.length >> 1;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(code)) return null;
    out[i] = code;
  }
  return out;
}

// Shared fast TS/JS standard structural validator matching S10 EchoSchemaZod
export function validateEchoStd(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.requestId !== 'string' || raw.requestId.length < 1) return null;
  const a = raw.author;
  if (!a || typeof a !== 'object') return null;
  if (!Number.isInteger(a.id) || a.id < 1) return null;
  if (typeof a.username !== 'string' || a.username.length < 1) return null;
  if (typeof a.verified !== 'boolean') return null;
  const items = raw.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 5000) return null;
  let checksum = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || typeof it !== 'object') return null;
    if (!Number.isInteger(it.id) || it.id < 1) return null;
    if (typeof it.text !== 'string' || it.text.length < 1 || it.text.length > 1000) return null;
    if (!Array.isArray(it.tags)) return null;
    for (let j = 0; j < it.tags.length; j++) {
      if (typeof it.tags[j] !== 'string') return null;
    }
    const m = it.metrics;
    if (!m || typeof m !== 'object') return null;
    if (!Number.isInteger(m.likes) || m.likes < 0) return null;
    if (!Number.isInteger(m.reposts) || m.reposts < 0) return null;
    const n = it.nested;
    if (!n || typeof n !== 'object') return null;
    if (n.region !== 'us' && n.region !== 'eu' && n.region !== 'apac') return null;
    if (!Array.isArray(n.flags)) return null;
    for (let j = 0; j < n.flags.length; j++) {
      if (typeof n.flags[j] !== 'boolean') return null;
    }
    checksum += it.id + m.likes;
  }
  return { count: items.length, checksum, data: raw };
}

export async function createBenchHandler(opts) {
  const runtimeLabel = opts.runtimeLabel;
  const zodValidate = opts.zodValidate || null;
  const jwtSecret = opts.jwtSecret || 'wave2-s8-jwt-secret-key-bench-2026';
  const webhookSecret = opts.webhookSecret || 'wave3-webhook-secret';

  const jwtKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(jwtSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );

  const webhookKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(webhookSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  async function signJwt(sub, role) {
    const hdr = b64urlEncode(enc.encode('{"alg":"HS256","typ":"JWT"}'));
    const now = Math.floor(Date.now() / 1000);
    const pay = b64urlEncode(enc.encode(JSON.stringify({ sub, role, iat: now, exp: now + 3600 })));
    const input = `${hdr}.${pay}`;
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', jwtKey, enc.encode(input)));
    return `${input}.${b64urlEncode(sig)}`;
  }

  async function verifyJwt(token) {
    const dot1 = token.indexOf('.');
    if (dot1 <= 0) return null;
    const dot2 = token.indexOf('.', dot1 + 1);
    if (dot2 <= dot1 + 1 || dot2 + 1 >= token.length) return null;
    if (token.indexOf('.', dot2 + 1) !== -1) return null;
    let sigBytes;
    try {
      sigBytes = b64urlDecode(token.slice(dot2 + 1));
    } catch {
      return null;
    }
    if (sigBytes.byteLength !== 32) return null;
    const ok = await crypto.subtle.verify('HMAC', jwtKey, sigBytes, enc.encode(token.slice(0, dot2)));
    if (!ok) return null;
    try {
      const hdr = JSON.parse(dec.decode(b64urlDecode(token.slice(0, dot1))));
      if (hdr.alg !== 'HS256') return null;
      const pay = JSON.parse(dec.decode(b64urlDecode(token.slice(dot1 + 1, dot2))));
      if (typeof pay.sub !== 'string' || !pay.sub) return null;
      if (pay.role !== 'reader' && pay.role !== 'writer' && pay.role !== 'admin') return null;
      if (typeof pay.exp === 'number' && pay.exp < Math.floor(Date.now() / 1000)) return null;
      return { sub: pay.sub, role: pay.role };
    } catch {
      return null;
    }
  }

  // GCRA rate limiter (in-memory TAT per key)
  // Default high burst/rate for load test; tight bucket for /protected/ratelimit-test
  const gcraTat = new Map();
  function checkGcra(key, emissionIntervalMs, burstCapacity) {
    const now = performance.now();
    const limitOffset = emissionIntervalMs * (burstCapacity - 1);
    const tat = gcraTat.get(key) ?? now;
    const newTat = Math.max(now, tat) + emissionIntervalMs;
    if (newTat - now > limitOffset + emissionIntervalMs) {
      return { allowed: false, retryAfterMs: Math.ceil(newTat - now - limitOffset - emissionIntervalMs) };
    }
    if (gcraTat.size > 10_000) gcraTat.clear();
    gcraTat.set(key, newTat);
    return { allowed: true, retryAfterMs: 0 };
  }

  // Webhook idempotency map (bounded 10k)
  const seenDeliveries = new Map();

  // SSE fan-out state
  const sseSubs = new Set();
  const SSE_CONNECTED = enc.encode(': connected\n\n');
  let sseSeq = 0;

  let stats = { authOk: 0, auth401: 0, auth403: 0, auth429: 0, webhooksOk: 0, webhooksRejected: 0 };

  function jsonRes(obj, status = 200) {
    return new Response(JSON.stringify(obj), { status, headers: JSON_HDR });
  }

  return async function handle(req) {
    const rawUrl = req.url;
    const pathStart = rawUrl.indexOf('/', 8);
    const qIdx = pathStart === -1 ? -1 : rawUrl.indexOf('?', pathStart);
    const path = pathStart === -1 ? '/' : qIdx === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, qIdx);
    const method = req.method;

    if (method === 'GET' && path === '/up') {
      return new Response('{"ok":true}', { status: 200, headers: JSON_HDR });
    }

    if (method === 'GET' && path === '/public/ping') {
      return new Response(`{"ok":true,"runtime":"${runtimeLabel}"}`, { status: 200, headers: JSON_HDR });
    }

    if (method === 'GET' && path === '/stats') {
      return jsonRes({ runtime: runtimeLabel, ...stats, sseActive: sseSubs.size });
    }

    if (method === 'POST' && path === '/auth/issue') {
      const body = await req.json().catch(() => ({}));
      const sub = typeof body.sub === 'string' && body.sub ? body.sub : 'usr-bench';
      const role = body.role === 'admin' || body.role === 'writer' ? body.role : 'reader';
      const token = await signJwt(sub, role);
      return jsonRes({ token });
    }

    if (method === 'GET' && (path === '/protected/chirps' || path === '/protected/admin' || path === '/protected/ratelimit-test')) {
      const auth = req.headers.get('authorization');
      if (!auth || (!auth.startsWith('Bearer ') && !auth.startsWith('bearer '))) {
        stats.auth401++;
        return jsonRes({ code: 'UNAUTHORIZED' }, 401);
      }
      const token = auth.slice(7).trim();
      const ident = await verifyJwt(token);
      if (!ident) {
        stats.auth401++;
        return jsonRes({ code: 'UNAUTHORIZED' }, 401);
      }
      if (path === '/protected/admin' && ident.role !== 'admin') {
        stats.auth403++;
        return jsonRes({ code: 'FORBIDDEN' }, 403);
      }
      if (path === '/protected/ratelimit-test') {
        const rl = checkGcra(`tight:${ident.sub}`, 1000, 2);
        if (!rl.allowed) {
          stats.auth429++;
          return jsonRes({ code: 'RATE_LIMITED', retryAfterMs: rl.retryAfterMs }, 429);
        }
        stats.authOk++;
        return jsonRes({ ok: true, sub: ident.sub });
      }
      // GCRA rate limit check with high sustained ceiling (100k RPS / 10k burst) so valid load exercises algorithm without tripping 429
      const rl = checkGcra(`load:${ident.sub}`, 0.01, 10_000);
      if (!rl.allowed) {
        stats.auth429++;
        return jsonRes({ code: 'RATE_LIMITED' }, 429);
      }
      stats.authOk++;
      return jsonRes({ ok: true, sub: ident.sub, role: ident.role, items: [] });
    }

    if (method === 'POST' && path === '/echo/validate') {
      const mode = qIdx !== -1 && rawUrl.slice(qIdx).includes('mode=zod') ? 'zod' : 'std';
      let raw;
      try {
        raw = await req.json();
      } catch {
        return jsonRes({ ok: false, code: 'INVALID_JSON' }, 400);
      }
      if (mode === 'zod') {
        if (!zodValidate) return jsonRes({ ok: false, code: 'ZOD_UNSUPPORTED' }, 501);
        const parsed = zodValidate(raw);
        if (!parsed) return jsonRes({ ok: false, code: 'VALIDATION_ERROR' }, 400);
        return jsonRes({ ok: true, count: parsed.count, checksum: parsed.checksum, data: parsed.data });
      }
      const out = validateEchoStd(raw);
      if (!out) return jsonRes({ ok: false, code: 'VALIDATION_ERROR' }, 400);
      return jsonRes({ ok: true, count: out.count, checksum: out.checksum, data: out.data });
    }

    if (method === 'POST' && path === '/webhooks/hmac') {
      const sigHdr = req.headers.get('x-signature-256') ?? '';
      const tsHdr = req.headers.get('x-timestamp') ?? '';
      const dlvId = req.headers.get('x-delivery-id') ?? '';
      const ts = Number.parseInt(tsHdr, 10);
      const nowSec = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 120) {
        try { await req.body?.cancel(); } catch {}
        stats.webhooksRejected++;
        return jsonRes({ error: 'stale_timestamp' }, 401);
      }
      const bodyBytes = new Uint8Array(await req.arrayBuffer());
      if (!sigHdr.startsWith('sha256=') || sigHdr.length !== 71) {
        stats.webhooksRejected++;
        return jsonRes({ error: 'invalid_signature' }, 401);
      }
      const sigBytes = hexToBytes(sigHdr.slice(7));
      if (!sigBytes || sigBytes.byteLength !== 32) {
        stats.webhooksRejected++;
        return jsonRes({ error: 'invalid_signature' }, 401);
      }
      const ok = await crypto.subtle.verify('HMAC', webhookKey, sigBytes, bodyBytes);
      if (!ok) {
        stats.webhooksRejected++;
        return jsonRes({ error: 'invalid_signature' }, 401);
      }
      const isDup = dlvId.length > 0 && seenDeliveries.has(dlvId);
      if (!isDup && dlvId.length > 0) {
        if (seenDeliveries.size >= 10_000) {
          const oldest = seenDeliveries.keys().next().value;
          if (oldest !== undefined) seenDeliveries.delete(oldest);
        }
        seenDeliveries.set(dlvId, nowSec);
      }
      stats.webhooksOk++;
      return jsonRes({ accepted: true, duplicate: isDup }, 202);
    }

    if (method === 'GET' && path === '/sse') {
      let sub = null;
      const body = new ReadableStream({
        start(ctrl) {
          sub = {
            push(bytes) {
              try {
                ctrl.enqueue(bytes);
              } catch {
                sseSubs.delete(sub);
              }
            },
            close() {
              sseSubs.delete(sub);
              try { ctrl.close(); } catch {}
            },
          };
          sseSubs.add(sub);
          ctrl.enqueue(SSE_CONNECTED);
        },
        cancel() {
          if (sub) sseSubs.delete(sub);
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
      });
    }

    if (method === 'POST' && path === '/sse/publish') {
      const body = await req.json().catch(() => ({}));
      const seq = ++sseSeq;
      const frame = enc.encode(`id: ${seq}\ndata: ${JSON.stringify({ seq, ts: body.ts ?? Date.now() })}\n\n`);
      let delivered = 0;
      for (const sub of sseSubs) {
        sub.push(frame);
        delivered++;
      }
      return jsonRes({ ok: true, seq, delivered });
    }

    return jsonRes({ error: 'not_found' }, 404);
  };
}
