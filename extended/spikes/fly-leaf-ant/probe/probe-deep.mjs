import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FL_DIST = resolve(HERE, '../fly-leaf-src/dist');

const rt = globalThis.Ant ? 'ant' : globalThis.Deno ? 'deno' : globalThis.Bun ? 'bun' : 'node';
const rtFile = rt === 'ant' ? 'rt.ant.mjs' : rt === 'deno' ? 'rt.deno.mjs' : rt === 'bun' ? 'rt.bun.mjs' : 'rt.node.mjs';

const out = { runtime: rt, leafDefaultKeys: [], rtExports: {}, extraChecks: {} };

// 1. Check leaf.full.mjs default export vs named
const fullMod = await import(`${FL_DIST}/leaf.full.mjs`);
const fullDef = fullMod.default;
out.leafDefaultKeys = fullDef ? Object.keys(fullDef).sort() : [];
out.leafNamedKeys = Object.keys(fullMod).sort();

// 2. Check rt.*.mjs direct import
const rtMod = await import(`${FL_DIST}/${rtFile}`);
out.rtKeys = Object.keys(rtMod).sort();

for (const [label, obj] of [['leaf.full.default', fullDef], ['leaf.full.named', fullMod], [rtFile, rtMod]]) {
  if (!obj) continue;
  const r = {};
  try {
    r.errorsNotFound = typeof obj.errors?.NotFound;
    if (obj.errors?.NotFound) r.errInstance = new obj.errors.NotFound('x') instanceof Error;
  } catch (e) { r.errorsErr = String(e); }
  r.watchFs = typeof obj.watchFs;
  if (typeof obj.watchFs === 'function') {
    try {
      const tmp = await obj.makeTempDir({ prefix: 'fl-w-' });
      const w = obj.watchFs(tmp);
      const evs = [];
      const p = (async () => {
        for await (const ev of w) { evs.push(ev.kind); w.close(); break; }
      })();
      await new Promise((res) => setTimeout(res, 30));
      await obj.writeTextFile(`${tmp}/a.txt`, '1');
      await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('watchFs timeout')), 1000))]);
      await obj.remove(tmp, { recursive: true });
      r.watchFsWorks = evs;
    } catch (e) { r.watchFsErr = String(e); }
  }
  r.Command = typeof obj.Command;
  if (typeof obj.Command === 'function') {
    try {
      const o = await new obj.Command('/bin/sh', { args: ['-c', 'echo hi'], stdout: 'piped' }).output();
      r.CommandWorks = new TextDecoder().decode(o.stdout).trim();
    } catch (e) { r.CommandErr = String(e); }
  }
  r.addSignalListener = typeof obj.addSignalListener;
  if (typeof obj.addSignalListener === 'function') {
    try {
      const fn = () => {};
      obj.addSignalListener('SIGUSR1', fn);
      obj.removeSignalListener('SIGUSR1', fn);
      r.signalWorks = true;
    } catch (e) { r.signalErr = String(e); }
  }
  out.rtExports[label] = r;
}

// 3. Fix @orpc/server test
try {
  const { os } = await import('@orpc/server');
  const { RPCHandler } = await import('@orpc/server/fetch');
  const { z } = await import('zod');
  const ping = os.input(z.object({ name: z.string() })).handler(({ input }) => ({ hi: input.name }));
  const handler = new RPCHandler({ ping });
  const req = new Request('http://localhost/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ json: { name: 'ant' } }),
  });
  const res = await handler.handle(req);
  const body = await res.response.json();
  out.extraChecks.orpc = { ok: res.matched && res.response.status === 200, body };
} catch (e) {
  out.extraChecks.orpc = { ok: false, error: String(e) };
}

// 4. Test srvx serve() actually binding & serving
try {
  const srvx = await import('srvx');
  const p = 19700 + Math.floor(Math.random() * 500);
  const s = srvx.serve({
    port: p,
    hostname: '127.0.0.1',
    silent: true,
    fetch: () => new Response('{"srvx":true}', { headers: { 'content-type': 'application/json' } }),
  });
  await s.ready();
  const res = await fetch(`http://127.0.0.1:${p}/`);
  const j = await res.json();
  await s.close();
  out.extraChecks.srvxServe = { ok: true, body: j };
} catch (e) {
  out.extraChecks.srvxServe = { ok: false, error: String(e) };
}

// 5. Test node:net loopback TCP socket (needed by pg / ioredis / mysql2)
try {
  const net = await import('node:net');
  const p = 19200 + Math.floor(Math.random() * 400);
  const res = await Promise.race([
    new Promise((resolve, reject) => {
      const srv = net.createServer((sock) => {
        sock.on('data', (d) => sock.write(d));
      });
      srv.on('error', reject);
      srv.listen(p, '127.0.0.1', () => {
        const cli = net.createConnection({ port: p, host: '127.0.0.1' }, () => {
          cli.write('ping-tcp');
        });
        cli.on('data', (d) => {
          const s = d.toString();
          cli.destroy();
          srv.close();
          resolve(s);
        });
        cli.on('error', (e) => { srv.close(); reject(e); });
      });
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('net timeout')), 2000)),
  ]);
  out.extraChecks.nodeNetTcp = { ok: res === 'ping-tcp', echo: res };
} catch (e) {
  out.extraChecks.nodeNetTcp = { ok: false, error: String(e) };
}

// 6. Test @opentelemetry/sdk-trace-base span export pipeline
try {
  const otel = await import('@opentelemetry/api');
  const sdk = await import('@opentelemetry/sdk-trace-base');
  const span = new sdk.BasicTracerProvider ? 'hasBasicTracerProvider' : 'noBasic';
  out.extraChecks.otelSdk = { ok: true, keys: Object.keys(sdk).slice(0, 12), span };
} catch (e) {
  out.extraChecks.otelSdk = { ok: false, error: String(e) };
}

console.log(JSON.stringify(out, null, 2));
process.exit?.(0);
