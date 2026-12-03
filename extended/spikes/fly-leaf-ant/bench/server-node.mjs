import http from 'node:http';
import LeafMod from '/app/fly-leaf/leaf.full.mjs';
await new Promise((r) => setTimeout(r, 0));
const Leaf = LeafMod.default ?? LeafMod;
if (!globalThis.Deno) globalThis.Deno = Leaf;

import { serve } from 'srvx';
import { createBenchHandler } from './shared-handler.mjs';
import { validateEchoZod } from './zod-validator.mjs';

const port = Number(Deno.env.get('PORT') ?? '8000');
const mode = Deno.env.get('NODE_SERVER_MODE') ?? 'srvx';
const label = Deno.env.get('RUNTIME_LABEL') ?? `node24-${mode}`;
const handler = await createBenchHandler({ runtimeLabel: label, zodValidate: validateEchoZod });

if (mode === 'raw-http') {
  const srv = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = `http://127.0.0.1:${port}${req.url || '/'}`;
    let body;
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      body = Buffer.concat(chunks);
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(', '));
    }
    const webRes = await handler(new Request(url, { method, headers, body }));
    const resHdrs = {};
    webRes.headers.forEach((v, k) => { resHdrs[k] = v; });
    res.writeHead(webRes.status, resHdrs);
    if (webRes.headers.get('content-type')?.includes('text/event-stream') && webRes.body) {
      const reader = webRes.body.getReader();
      req.on('close', () => { try { reader.cancel(); } catch {} });
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
        } catch {} finally {
          res.end();
        }
      })();
      return;
    }
    const buf = webRes.body ? Buffer.from(await webRes.arrayBuffer()) : null;
    res.end(buf);
  });
  srv.keepAliveTimeout = 60_000;
  srv.listen(port, '0.0.0.0', () => {
    console.log(JSON.stringify({ ready: true, runtime: label, mode, port }));
  });
} else {
  const srv = serve({ port, hostname: '0.0.0.0', silent: true, fetch: handler });
  await srv.ready();
  console.log(JSON.stringify({ ready: true, runtime: label, mode, port }));
}
