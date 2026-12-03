// Conformance probe across Deno 2.9.8, Node 24.20, Bun 1.4.5, and Ant 17.0.2f2c03cb.0
// Tests:
// 1. @ltgc/fly-leaf (leaf.full.mjs + leaf.async.mjs + shim loader check)
// 2. Web & WinterTC APIs (fetch, Request/Response/Headers, crypto.subtle HMAC/JWT, ReadableStream SSE, WebSocket, EventSource, Worker, Temporal)
// 3. Node built-ins (node:fs, node:path, node:os, node:process, node:crypto, node:http, node:net, node:child_process, node:async_hooks, node:worker_threads, node:timers)
// 4. Ecosystem packages in ./node_modules (zod@4, hono, @orpc/server, @orpc/contract, pg, ioredis, srvx, @opentelemetry/api)

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FL_DIST = resolve(HERE, '../fly-leaf-src/dist');

const results = {
  runtime: globalThis.Ant
    ? 'ant'
    : globalThis.Deno
    ? 'deno'
    : globalThis.Bun
    ? 'bun'
    : 'node',
  version:
    globalThis.Ant?.version ??
    globalThis.Deno?.version?.deno ??
    globalThis.Bun?.version ??
    globalThis.process?.versions?.node ??
    'unknown',
  flyLeaf: {},
  webApis: {},
  nodeBuiltins: {},
  packages: {},
  liveHttpAndSse: {},
};

async function check(bucket, name, fn) {
  try {
    const val = await fn();
    bucket[name] = { ok: true, detail: val ?? 'ok' };
  } catch (err) {
    bucket[name] = {
      ok: false,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

// 1. Load fly-leaf leaf.full.mjs & leaf.async.mjs
let Leaf = null;
await check(results.flyLeaf, 'import_leaf_full', async () => {
  Leaf = await import(`${FL_DIST}/leaf.full.mjs`);
  // Yield one tick in case async module init hasn't resolved node:timers yet
  await new Promise((r) => setTimeout(r, 0));
  return {
    backend: Leaf.version?.backend,
    engine: Leaf.version?.engine,
    release: Leaf.version?.release,
    denoTarget: Leaf.version?.deno,
  };
});

await check(results.flyLeaf, 'import_leaf_async', async () => {
  const m = await import(`${FL_DIST}/leaf.async.mjs`);
  return { asyncOnly: m.version?.asyncOnly, backend: m.version?.backend };
});

if (Leaf) {
  await check(results.flyLeaf, 'env_get_set_toObject', () => {
    Leaf.env.set('SPIKE_FL_TEST', 'hello_ant');
    const got = Leaf.env.get('SPIKE_FL_TEST');
    const obj = Leaf.env.toObject();
    Leaf.env.delete('SPIKE_FL_TEST');
    if (got !== 'hello_ant' || obj.SPIKE_FL_TEST !== 'hello_ant') {
      throw new Error(`mismatch got=${got}`);
    }
    return 'ok';
  });

  await check(results.flyLeaf, 'build_cwd_pid_execPath', () => ({
    os: Leaf.build?.os,
    arch: Leaf.build?.arch,
    target: Leaf.build?.target,
    cwd: Leaf.cwd(),
    pid: Leaf.pid,
    execPath: typeof Leaf.execPath === 'function' ? Leaf.execPath() : String(Leaf.execPath),
  }));

  await check(results.flyLeaf, 'errors_classes', () => {
    const e = new Leaf.errors.NotFound('missing');
    if (!(e instanceof Error)) throw new Error('NotFound not Error');
    return ['NotFound', 'PermissionDenied', 'AlreadyExists', 'NotSupported', 'BadResource']
      .map((k) => `${k}:${typeof Leaf.errors[k]}`)
      .join(',');
  });

  await check(results.flyLeaf, 'fs_async_roundtrip', async () => {
    const tmp = await Leaf.makeTempDir({ prefix: 'fl-probe-' });
    const f = `${tmp}/test.txt`;
    await Leaf.writeTextFile(f, 'fly-leaf-ok');
    const text = await Leaf.readTextFile(f);
    const st = await Leaf.stat(f);
    const entries = [];
    for await (const e of Leaf.readDir(tmp)) entries.push(e.name);
    await Leaf.remove(tmp, { recursive: true });
    if (text !== 'fly-leaf-ok' || !st.isFile || !entries.includes('test.txt')) {
      throw new Error(`fs mismatch text=${text} isFile=${st.isFile} entries=${entries}`);
    }
    return { size: st.size, entries };
  });

  await check(results.flyLeaf, 'fs_sync_roundtrip', async () => {
    const tmp = Leaf.makeTempDirSync({ prefix: 'fl-sync-' });
    const f = `${tmp}/sync.txt`;
    Leaf.writeTextFileSync(f, 'sync-ok');
    const text = Leaf.readTextFileSync(f);
    const st = Leaf.statSync(f);
    Leaf.removeSync(tmp, { recursive: true });
    if (text !== 'sync-ok' || !st.isFile) throw new Error('sync mismatch');
    return 'ok';
  });

  await check(results.flyLeaf, 'fs_watchFs', async () => {
    const tmp = await Leaf.makeTempDir({ prefix: 'fl-watch-' });
    const watcher = Leaf.watchFs(tmp);
    const events = [];
    const done = (async () => {
      for await (const ev of watcher) {
        events.push(ev.kind);
        if (events.length >= 1) {
          watcher.close();
          break;
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 30));
    await Leaf.writeTextFile(`${tmp}/ev.txt`, '1');
    await Promise.race([
      done,
      new Promise((_, rej) => setTimeout(() => rej(new Error('watchFs timeout')), 1500)),
    ]);
    await Leaf.remove(tmp, { recursive: true });
    return { events };
  });

  await check(results.flyLeaf, 'process_Command', async () => {
    const cmd = new Leaf.Command('/bin/sh', { args: ['-c', 'echo flyleaf_cmd'], stdout: 'piped', stderr: 'piped' });
    const out = await cmd.output();
    const txt = new TextDecoder().decode(out.stdout).trim();
    if (!out.success || txt !== 'flyleaf_cmd') {
      throw new Error(`cmd failed code=${out.code} txt=${txt}`);
    }
    return { code: out.code, txt };
  });

  await check(results.flyLeaf, 'permissions_query', async () => {
    const p = await Leaf.permissions.query({ name: 'read' });
    return { state: p.state };
  });

  await check(results.flyLeaf, 'signal_listener', () => {
    const fn = () => {};
    Leaf.addSignalListener('SIGUSR1', fn);
    Leaf.removeSignalListener('SIGUSR1', fn);
    return 'ok';
  });

  await check(results.flyLeaf, 'unsupported_deno_apis_absent', () => ({
    serve: typeof Leaf.serve,
    openKv: typeof Leaf.openKv,
    cron: typeof Leaf.cron,
    listen: typeof Leaf.listen,
    connect: typeof Leaf.connect,
    dlopen: typeof Leaf.dlopen,
  }));
}

// 2. Web & NetScript APIs
await check(results.webApis, 'Request_Response_Headers', async () => {
  const req = new Request('http://localhost/x?a=1', { method: 'POST', headers: { 'x-test': '1' }, body: 'hi' });
  const res = new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json' } });
  return { reqBody: await req.text(), resStatus: res.status, hdr: res.headers.get('content-type') };
});

await check(results.webApis, 'crypto_subtle_hmac_sha256', async () => {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode('secret-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('hello world'));
  const ok = await crypto.subtle.verify('HMAC', key, sig, enc.encode('hello world'));
  if (!ok) throw new Error('verify false');
  return { sigBytes: sig.byteLength };
});

await check(results.webApis, 'ReadableStream_pipe_cancel', async () => {
  let chunks = [];
  const rs = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: 1\n\n'));
      c.close();
    },
  });
  const r = rs.getReader();
  while (true) {
    const { done, value } = await r.read();
    if (done) break;
    chunks.push(new TextDecoder().decode(value));
  }
  return { chunks };
});

await check(results.webApis, 'Temporal', () => {
  if (typeof Temporal === 'undefined') throw new Error('Temporal undefined');
  return { now: Temporal.Now.instant().toString() };
});

await check(results.webApis, 'WebSocket_EventSource_globals', () => ({
  WebSocket: typeof globalThis.WebSocket,
  EventSource: typeof globalThis.EventSource,
  Worker: typeof globalThis.Worker,
  BroadcastChannel: typeof globalThis.BroadcastChannel,
}));

await check(results.webApis, 'Web_Worker_roundtrip', async () => {
  if (typeof Worker === 'undefined') throw new Error('Worker undefined');
  const wUrl = new URL('./probe-worker.mjs', import.meta.url);
  const w = new Worker(wUrl, { type: 'module' });
  const res = await Promise.race([
    new Promise((resolve, reject) => {
      w.onmessage = (e) => resolve(e.data);
      w.onerror = (e) => reject(new Error(e.message || 'worker error'));
      w.postMessage({ ping: 42 });
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('worker timeout')), 2000)),
  ]);
  w.terminate();
  return res;
});

// 3. Node built-ins
for (const mod of [
  'node:fs',
  'node:fs/promises',
  'node:path',
  'node:os',
  'node:process',
  'node:crypto',
  'node:http',
  'node:net',
  'node:child_process',
  'node:async_hooks',
  'node:worker_threads',
  'node:timers',
  'node:url',
  'node:util',
]) {
  await check(results.nodeBuiltins, mod, async () => {
    const m = await import(mod);
    if (mod === 'node:async_hooks') {
      const als = new m.AsyncLocalStorage();
      let got = null;
      await als.run({ traceId: 'abc' }, async () => {
        await new Promise((r) => setTimeout(r, 1));
        got = als.getStore()?.traceId;
      });
      if (got !== 'abc') throw new Error(`AsyncLocalStorage lost context: ${got}`);
      return 'AsyncLocalStorage ok';
    }
    if (mod === 'node:crypto') {
      const mac = m.createHmac('sha256', 'k').update('msg').digest('hex');
      if (mac.length !== 64) throw new Error('bad hmac');
      return 'createHmac ok';
    }
    return `keys=${Object.keys(m).length}`;
  });
}

// 4. Ecosystem packages (from ./node_modules)
await check(results.packages, 'zod_v4', async () => {
  const { z } = await import('zod');
  const s = z.object({ id: z.number().int().min(1), tags: z.array(z.string()) });
  const ok = s.safeParse({ id: 1, tags: ['a'] });
  const bad = s.safeParse({ id: 0, tags: 'no' });
  if (!ok.success || bad.success) throw new Error('zod parse mismatch');
  return 'ok';
});

await check(results.packages, 'hono', async () => {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.get('/ping', (c) => c.json({ ok: true }));
  const res = await app.request('http://localhost/ping');
  const body = await res.json();
  if (res.status !== 200 || !body.ok) throw new Error('hono request failed');
  return 'ok';
});

await check(results.packages, 'orpc_server_contract', async () => {
  const { oc } = await import('@orpc/contract');
  const { os, RPCHandler } = await import('@orpc/server/fetch');
  const { z } = await import('zod');
  const contract = oc.input(z.object({ name: z.string() })).handler ? null : null;
  const ping = os.input(z.object({ name: z.string() })).handler(({ input }) => ({ hi: input.name }));
  const handler = new RPCHandler({ ping });
  const req = new Request('http://localhost/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ json: { name: 'ant' } }),
  });
  const out = await handler.handle(req);
  if (!out.matched) throw new Error('orpc not matched');
  return { status: out.response.status };
});

await check(results.packages, 'pg_import', async () => {
  const pg = await import('pg');
  const Client = pg.Client || pg.default?.Client;
  if (typeof Client !== 'function') throw new Error('pg.Client missing');
  return { hasPool: typeof (pg.Pool || pg.default?.Pool) };
});

await check(results.packages, 'ioredis_import', async () => {
  const mod = await import('ioredis');
  const Redis = mod.default || mod.Redis;
  if (typeof Redis !== 'function') throw new Error('Redis class missing');
  const r = new Redis({ lazyConnect: true });
  r.disconnect();
  return 'lazyConnect ok';
});

await check(results.packages, 'srvx_import', async () => {
  const mod = await import('srvx');
  return { serveType: typeof mod.serve };
});

await check(results.packages, 'opentelemetry_api', async () => {
  const otel = await import('@opentelemetry/api');
  const tracer = otel.trace.getTracer('probe');
  return { hasStartSpan: typeof tracer.startSpan };
});

// 5. Live HTTP server + fetch + SSE streaming loopback
await check(results.liveHttpAndSse, 'http_and_sse_loopback', async () => {
  const enc = new TextEncoder();
  const port = 18700 + Math.floor(Math.random() * 1000);
  let closer = null;
  const handler = (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/ping') {
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/sse') {
      let timer;
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode('data: {"seq":1}\n\n'));
          timer = setTimeout(() => {
            try {
              ctrl.enqueue(enc.encode('data: {"seq":2}\n\n'));
              ctrl.close();
            } catch {}
          }, 25);
        },
        cancel() {
          clearTimeout(timer);
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  if (globalThis.Ant?.serve) {
    const s = Ant.serve({ port, hostname: '127.0.0.1', fetch: handler });
    closer = () => s?.stop?.() || s?.close?.();
  } else if (globalThis.Deno?.serve) {
    const s = Deno.serve({ port, hostname: '127.0.0.1', onListen: () => {} }, handler);
    closer = () => s.shutdown();
  } else if (globalThis.Bun?.serve) {
    const s = Bun.serve({ port, hostname: '127.0.0.1', fetch: handler });
    closer = () => s.stop(true);
  } else {
    const srvx = await import('srvx');
    const s = srvx.serve({ port, hostname: '127.0.0.1', fetch: handler, silent: true });
    await s.ready();
    closer = () => s.close();
  }

  try {
    const pingRes = await fetch(`http://127.0.0.1:${port}/ping`);
    const pingJson = await pingRes.json();
    const sseRes = await fetch(`http://127.0.0.1:${port}/sse`);
    const reader = sseRes.body.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(new TextDecoder().decode(value));
    }
    return { pingStatus: pingRes.status, pingJson, sseStatus: sseRes.status, sseText: chunks.join('') };
  } finally {
    try { await closer?.(); } catch {}
  }
});

console.log(JSON.stringify(results, null, 2));
process.exit?.(0);
