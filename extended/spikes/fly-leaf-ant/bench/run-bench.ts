// Self-contained DinD 1-vCPU benchmark runner for Spike Lane 7 (fly-leaf-ant)
// Run via: with-bench-lock.sh deno run --no-lock --config bench/deno-runner.json --allow-all bench/run-bench.ts

const DOCKER_HOST = 'tcp://framework-bench-dind:2375';
const DIND_HOST = 'framework-bench-dind';
const NET_NAME = 'spike-flyleaf-net';
const OUT_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/fly-leaf-ant/summary.json';

const enc = new TextEncoder();
const dec = new TextDecoder();

interface TargetSpec {
  id: string;
  label: string;
  image: string;
  env: Record<string, string>;
  hasFlyLeaf: boolean;
  hasZod: boolean;
  microCmd: string[];
}

const TARGETS: TargetSpec[] = [
  {
    id: 'deno-native',
    label: 'Deno 2.9.8 (Native Deno.*)',
    image: 'spike-flyleaf-deno-native:latest',
    env: { RUNTIME_LABEL: 'deno-native' },
    hasFlyLeaf: true, // image contains /app/fly-leaf for micro comparison
    hasZod: true,
    microCmd: ['/app/micro-runner.mjs'],
  },
  {
    id: 'deno-flyleaf',
    label: 'Deno 2.9.8 (@ltgc/fly-leaf preloaded)',
    image: 'spike-flyleaf-deno-flyleaf:latest',
    env: { RUNTIME_LABEL: 'deno-flyleaf' },
    hasFlyLeaf: true,
    hasZod: true,
    microCmd: ['/app/micro-runner.mjs'],
  },
  {
    id: 'node24-srvx',
    label: 'Node 24.20 (@ltgc/fly-leaf + srvx)',
    image: 'spike-flyleaf-node24:latest',
    env: { NODE_SERVER_MODE: 'srvx', RUNTIME_LABEL: 'node24-srvx' },
    hasFlyLeaf: true,
    hasZod: true,
    microCmd: ['/app/micro-runner.mjs'],
  },
  {
    id: 'node24-raw-http',
    label: 'Node 24.20 (@ltgc/fly-leaf + node:http)',
    image: 'spike-flyleaf-node24:latest',
    env: { NODE_SERVER_MODE: 'raw-http', RUNTIME_LABEL: 'node24-raw-http' },
    hasFlyLeaf: false, // identical runtime to node24-srvx for micro
    hasZod: true,
    microCmd: ['/app/micro-runner.mjs'],
  },
  {
    id: 'bun-flyleaf',
    label: 'Bun 1.4.5 (@ltgc/fly-leaf + Bun.serve)',
    image: 'spike-flyleaf-bun:latest',
    env: { RUNTIME_LABEL: 'bun-flyleaf' },
    hasFlyLeaf: true,
    hasZod: true,
    microCmd: ['/app/micro-runner.mjs'],
  },
  {
    id: 'ant-native',
    label: 'Ant 17.0.2f2c03cb.0 (Native Ant.serve)',
    image: 'spike-flyleaf-ant-native:latest',
    env: { RUNTIME_LABEL: 'ant-native' },
    hasFlyLeaf: false,
    hasZod: false,
    microCmd: ['/app/micro-runner.mjs'],
  },
  {
    id: 'ant-flyleaf',
    label: 'Ant 17.0.2f2c03cb.0 (@ltgc/fly-leaf + Hono + Zod 4)',
    image: 'spike-flyleaf-ant-flyleaf:latest',
    env: { RUNTIME_LABEL: 'ant-flyleaf' },
    hasFlyLeaf: true,
    hasZod: true,
    microCmd: ['/app/micro-runner.mjs'],
  },
];

async function docker(args: string[]) {
  const cmd = new Deno.Command('docker', {
    args,
    env: { ...Deno.env.toObject(), DOCKER_HOST },
    stdout: 'piped',
    stderr: 'piped',
  });
  const out = await cmd.output();
  return {
    code: out.code,
    stdout: dec.decode(out.stdout),
    stderr: dec.decode(out.stderr),
  };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samples: number[]) {
  if (samples.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    p99: Number(percentile(sorted, 99).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

function parseMemMiB(raw: string): number {
  const first = raw.split('/')[0]?.trim() ?? '';
  const m = /^([0-9.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)$/i.exec(first);
  if (!m) return 0;
  const v = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u === 'b') return Number((v / (1024 * 1024)).toFixed(2));
  if (u === 'kib') return Number((v / 1024).toFixed(2));
  if (u === 'kb') return Number(((v * 1000) / (1024 * 1024)).toFixed(2));
  if (u === 'mib') return Number(v.toFixed(2));
  if (u === 'mb') return Number(((v * 1e6) / (1024 * 1024)).toFixed(2));
  if (u === 'gib') return Number((v * 1024).toFixed(2));
  if (u === 'gb') return Number(((v * 1e9) / (1024 * 1024)).toFixed(2));
  return Number(v.toFixed(2));
}

async function sampleStats(cname: string): Promise<{ memMiB: number; cpuPct: number }> {
  const res = await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}|{{.CPUPerc}}', cname]);
  if (res.code !== 0 || !res.stdout.trim()) return { memMiB: 0, cpuPct: 0 };
  const [memRaw, cpuRaw] = res.stdout.trim().split('|');
  const cpu = Number.parseFloat((cpuRaw ?? '0').replace('%', '').trim()) || 0;
  return { memMiB: parseMemMiB(memRaw ?? ''), cpuPct: Number(cpu.toFixed(2)) };
}

async function getImageSizeMB(image: string) {
  const res = await docker(['image', 'inspect', '--format', '{{.Size}}', image]);
  const bytes = Number.parseInt(res.stdout.trim(), 10) || 0;
  return {
    bytes,
    mb: Number((bytes / 1_000_000).toFixed(2)),
    mib: Number((bytes / (1024 * 1024)).toFixed(2)),
  };
}

async function waitForHttp200(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        await res.arrayBuffer();
        if (res.status === 200) return;
      } finally {
        clearTimeout(t);
      }
    } catch {
      // retry
    }
    await sleep(15);
  }
  throw new Error(`Timed out waiting for HTTP 200 at ${url}`);
}

async function runHttpBurst(opts: {
  concurrency: number;
  durationMs: number;
  requestFn: (seq: number) => Promise<boolean>;
}) {
  const latencies: number[] = [];
  let requests = 0;
  let errors = 0;
  let seq = 0;
  const tStart = performance.now();
  const stopAt = tStart + opts.durationMs;

  const worker = async () => {
    while (performance.now() < stopAt) {
      const id = ++seq;
      const t0 = performance.now();
      let ok = false;
      try {
        ok = await opts.requestFn(id);
      } catch {
        ok = false;
      }
      const dt = performance.now() - t0;
      requests++;
      if (ok) latencies.push(dt);
      else errors++;
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, () => worker()));
  const elapsedSec = Math.max(0.001, (performance.now() - tStart) / 1000);
  return {
    concurrency: opts.concurrency,
    durationMs: opts.durationMs,
    requests,
    errors,
    rps: Number(((requests - errors) / elapsedSec).toFixed(2)),
    latencyMs: summarizeLatencies(latencies),
  };
}

async function hmacSha256Header(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  let hex = '';
  for (let i = 0; i < sig.length; i++) hex += sig[i].toString(16).padStart(2, '0');
  return `sha256=${hex}`;
}

function buildSizedPayloads() {
  const build = (itemCount: number, padLen: number) => {
    const text = 'x'.repeat(padLen);
    const obj = {
      requestId: `req-${itemCount}-${padLen}`,
      author: { id: 1, username: 'author1', verified: true },
      items: Array.from({ length: itemCount }, (_, idx) => ({
        id: idx + 1,
        text: `Chirp ${idx + 1} ${text}`,
        tags: ['bench', 's10'],
        metrics: { likes: idx + 5, reposts: idx % 7 },
        nested: {
          region: idx % 3 === 0 ? 'eu' : idx % 3 === 1 ? 'us' : 'apac',
          flags: [true, idx % 2 === 0],
        },
      })),
    };
    const json = JSON.stringify(obj);
    const expectedChecksum = obj.items.reduce((s, x) => s + x.id + x.metrics.likes, 0);
    return { json, bytes: enc.encode(json).byteLength, expectedChecksum };
  };
  return {
    '200b': build(1, 20),
    '10kb': build(62, 42),
  };
}

async function cleanupAllSpike() {
  const ps = await docker(['ps', '-aq', '--filter', 'name=spike-flyleaf-']).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const cids = ps.stdout.trim().split(/\s+/).filter(Boolean);
  if (cids.length > 0) await docker(['rm', '-f', ...cids]).catch(() => {});
  const net = await docker(['network', 'ls', '--filter', 'name=spike-flyleaf-', '-q']).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const nids = net.stdout.trim().split(/\s+/).filter(Boolean);
  for (const nid of nids) await docker(['network', 'rm', nid]).catch(() => {});
}

async function measureColdStart(spec: TargetSpec, trials = 5) {
  const rawMs: number[] = [];
  for (let i = 0; i < trials; i++) {
    const cname = `spike-flyleaf-cs-${spec.id}-${i}`;
    await docker(['rm', '-f', cname]);
    const envArgs: string[] = ['-e', 'PORT=8000'];
    for (const [k, v] of Object.entries(spec.env)) envArgs.push('-e', `${k}=${v}`);
    try {
      const t0 = performance.now();
      const run = await docker([
        'run', '-d',
        '--name', cname,
        '--network', NET_NAME,
        '--cpus=1.0',
        '--cpuset-cpus=2',
        '--memory=4g',
        '--memory-swap=4g',
        '--ulimit', 'nofile=65536:65536',
        ...envArgs,
        '-p', '0:8000',
        spec.image,
      ]);
      if (run.code !== 0) throw new Error(`cold-start run failed: ${run.stderr}`);
      const portRes = await docker(['port', cname, '8000/tcp']);
      const port = Number(portRes.stdout.trim().split(':').pop());
      await waitForHttp200(`http://${DIND_HOST}:${port}/up`, 25_000);
      rawMs.push(Number((performance.now() - t0).toFixed(2)));
    } finally {
      await docker(['rm', '-f', cname]);
    }
  }
  const s = summarizeLatencies(rawMs);
  return { trials, minMs: s.min, p50Ms: s.p50, p95Ms: s.p95, maxMs: s.max, rawMs };
}

async function runSseFanOut(baseUrl: string, cname: string, socketCount = 100, messages = 10) {
  const beforeRssMiB = (await sampleStats(cname)).memMiB;
  const sockets: Array<{
    ctrl: AbortController;
    reader: ReadableStreamDefaultReader<Uint8Array>;
    received: number;
    timestamps: number[];
    done: Promise<void>;
  }> = [];

  try {
    // Open sockets in batches of 25
    for (let i = 0; i < socketCount; i++) {
      const ctrl = new AbortController();
      const res = await fetch(`${baseUrl}/sse`, { signal: ctrl.signal });
      if (res.status !== 200 || !res.body) {
        throw new Error(`SSE status=${res.status}`);
      }
      const reader = res.body.getReader();
      const entry = {
        ctrl,
        reader,
        received: 0,
        timestamps: [] as number[],
        done: Promise.resolve(),
      };
      // Wait for ': connected' first frame before proceeding
      const first = await Promise.race([
        reader.read(),
        sleep(3000).then(() => ({ done: true, value: undefined })),
      ]);
      if (first.done) throw new Error(`SSE socket ${i} closed before connected`);

      entry.done = (async () => {
        let buf = '';
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              const frame = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              if (frame.includes('data:')) {
                entry.received++;
                entry.timestamps.push(performance.now());
              }
            }
          }
        } catch {
          // closed
        }
      })();
      sockets.push(entry);
    }

    const connectedRssMiB = (await sampleStats(cname)).memMiB;
    const pubStart = performance.now();
    const deliveryLatencies: number[] = [];

    for (let m = 0; m < messages; m++) {
      const tPub = performance.now();
      const pRes = await fetch(`${baseUrl}/sse/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ts: Date.now() }),
      });
      await pRes.arrayBuffer();
      const targetSeq = m + 1;
      // Wait up to 3000ms for all sockets to receive targetSeq
      const waitEnd = performance.now() + 3000;
      while (performance.now() < waitEnd) {
        let ready = 0;
        for (const s of sockets) if (s.received >= targetSeq) ready++;
        if (ready === sockets.length) break;
        await sleep(5);
      }
      for (const s of sockets) {
        if (s.timestamps.length >= targetSeq) {
          deliveryLatencies.push(s.timestamps[targetSeq - 1] - tPub);
        }
      }
    }

    const elapsedSec = Math.max(0.001, (performance.now() - pubStart) / 1000);
    const totalExpected = socketCount * messages;
    const totalReceived = sockets.reduce((acc, s) => acc + s.received, 0);
    const afterRssMiB = (await sampleStats(cname)).memMiB;
    const deltaRssMiB = Number(Math.max(0, connectedRssMiB - beforeRssMiB).toFixed(2));
    return {
      ok: totalReceived === totalExpected,
      sockets: socketCount,
      messages,
      expectedDeliveries: totalExpected,
      receivedDeliveries: totalReceived,
      missedDeliveries: totalExpected - totalReceived,
      eventsPerSec: Number((totalReceived / elapsedSec).toFixed(2)),
      deliveryLatencyMs: summarizeLatencies(deliveryLatencies),
      beforeRssMiB,
      connectedRssMiB,
      afterRssMiB,
      deltaRssMiB,
      miBPer1kSockets: Number(((deltaRssMiB / socketCount) * 1000).toFixed(2)),
    };
  } catch (err) {
    return {
      ok: false,
      sockets: socketCount,
      messages,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    for (const s of sockets) {
      try { await s.reader.cancel(); } catch {}
      try { s.ctrl.abort(); } catch {}
    }
    await sleep(50);
  }
}

async function benchTarget(spec: TargetSpec) {
  console.log(`\n=== Benchmarking ${spec.id} (${spec.label}) ===`);
  const imageSize = await getImageSizeMB(spec.image);
  const coldStart = await measureColdStart(spec, 5);
  console.log(`  Image: ${imageSize.mb} MB | Cold Start p50=${coldStart.p50Ms}ms (min=${coldStart.minMs}, max=${coldStart.maxMs})`);

  const cname = `spike-flyleaf-app-${spec.id}`;
  await docker(['rm', '-f', cname]);
  const envArgs: string[] = ['-e', 'PORT=8000'];
  for (const [k, v] of Object.entries(spec.env)) envArgs.push('-e', `${k}=${v}`);

  const run = await docker([
    'run', '-d',
    '--name', cname,
    '--network', NET_NAME,
    '--cpus=1.0',
    '--cpuset-cpus=2',
    '--memory=4g',
    '--memory-swap=4g',
    '--ulimit', 'nofile=65536:65536',
    ...envArgs,
    '-p', '0:8000',
    spec.image,
  ]);
  if (run.code !== 0) throw new Error(`run ${spec.id} failed: ${run.stderr}`);

  let peakMemMiB = 0;
  let peakCpuPct = 0;
  const trackStats = async () => {
    const s = await sampleStats(cname);
    peakMemMiB = Math.max(peakMemMiB, s.memMiB);
    peakCpuPct = Math.max(peakCpuPct, s.cpuPct);
    return s;
  };

  try {
    const portRes = await docker(['port', cname, '8000/tcp']);
    const port = Number(portRes.stdout.trim().split(':').pop());
    const baseUrl = `http://${DIND_HOST}:${port}`;
    await waitForHttp200(`${baseUrl}/up`, 25_000);
    await sleep(200);
    const idleStats = await trackStats();
    const idleMemMiB = idleStats.memMiB;

    // 1. Functional checks: Auth RBAC, GCRA 429, Webhook 401/202, Validation 400/200
    const issueRes = await fetch(`${baseUrl}/auth/issue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sub: 'usr-bench-load', role: 'reader' }),
    });
    const { token: readerJwt } = (await issueRes.json()) as { token: string };

    const unauthStatus = (await fetch(`${baseUrl}/protected/chirps`)).status;
    const adminForbiddenStatus = (
      await fetch(`${baseUrl}/protected/admin`, { headers: { authorization: `Bearer ${readerJwt}` } })
    ).status;
    const rl1 = (await fetch(`${baseUrl}/protected/ratelimit-test`, { headers: { authorization: `Bearer ${readerJwt}` } })).status;
    const rl2 = (await fetch(`${baseUrl}/protected/ratelimit-test`, { headers: { authorization: `Bearer ${readerJwt}` } })).status;
    const rl3 = (await fetch(`${baseUrl}/protected/ratelimit-test`, { headers: { authorization: `Bearer ${readerJwt}` } })).status;

    const testBody = JSON.stringify({ event: 'chirp.webhook', id: 1 });
    const nowSec = Math.floor(Date.now() / 1000);
    const webhookSecret = 'wave3-webhook-secret';
    const validSig = await hmacSha256Header(webhookSecret, testBody);
    const whBad = (
      await fetch(`${baseUrl}/webhooks/hmac`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature-256': 'sha256=' + '0'.repeat(64), 'x-timestamp': String(nowSec), 'x-delivery-id': 'chk-1' },
        body: testBody,
      })
    ).status;
    const wh1 = await (
      await fetch(`${baseUrl}/webhooks/hmac`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature-256': validSig, 'x-timestamp': String(nowSec), 'x-delivery-id': 'chk-2' },
        body: testBody,
      })
    ).json();
    const wh2 = await (
      await fetch(`${baseUrl}/webhooks/hmac`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature-256': validSig, 'x-timestamp': String(nowSec), 'x-delivery-id': 'chk-2' },
        body: testBody,
      })
    ).json();

    const functionalOk =
      unauthStatus === 401 &&
      adminForbiddenStatus === 403 &&
      rl1 === 200 &&
      rl2 === 200 &&
      rl3 === 429 &&
      whBad === 401 &&
      wh1.duplicate === false &&
      wh2.duplicate === true;
    console.log(`  Functional checks: ok=${functionalOk} (401=${unauthStatus}, 403=${adminForbiddenStatus}, gcra=[${rl1},${rl2},${rl3}], whDup=[${wh1.duplicate},${wh2.duplicate}])`);

    // 2. Plain JSON GET (/public/ping, c=16)
    await runHttpBurst({
      concurrency: 16,
      durationMs: 600,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/public/ping`);
        await r.arrayBuffer();
        return r.status === 200;
      },
    });
    const publicPing = await runHttpBurst({
      concurrency: 16,
      durationMs: 3000,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/public/ping`);
        await r.arrayBuffer();
        return r.status === 200;
      },
    });
    await trackStats();
    console.log(`  /public/ping: ${publicPing.rps} RPS (p50=${publicPing.latencyMs.p50}ms, p99=${publicPing.latencyMs.p99}ms, err=${publicPing.errors})`);

    // 3. Protected RBAC + GCRA (/protected/chirps, c=16)
    await runHttpBurst({
      concurrency: 16,
      durationMs: 600,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/protected/chirps`, { headers: { authorization: `Bearer ${readerJwt}` } });
        await r.arrayBuffer();
        return r.status === 200;
      },
    });
    const protectedAuth = await runHttpBurst({
      concurrency: 16,
      durationMs: 3000,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/protected/chirps`, { headers: { authorization: `Bearer ${readerJwt}` } });
        await r.arrayBuffer();
        return r.status === 200;
      },
    });
    await trackStats();
    const retentionPct = publicPing.rps > 0 ? Number(((protectedAuth.rps / publicPing.rps) * 100).toFixed(2)) : 0;
    console.log(`  /protected/chirps: ${protectedAuth.rps} RPS (${retentionPct}% retention, p50=${protectedAuth.latencyMs.p50}ms, p99=${protectedAuth.latencyMs.p99}ms, err=${protectedAuth.errors})`);

    // 4. JSON Validation (200B & 10KB) - Standard TS + Zod 4
    const payloads = buildSizedPayloads();
    const validation: Record<string, unknown> = {};
    const modes: Array<'std' | 'zod'> = spec.hasZod ? ['std', 'zod'] : ['std'];
    for (const mode of modes) {
      const modeOut: Record<string, unknown> = {};
      for (const tier of ['200b', '10kb'] as const) {
        const p = payloads[tier];
        await runHttpBurst({
          concurrency: 16,
          durationMs: 500,
          requestFn: async () => {
            const r = await fetch(`${baseUrl}/echo/validate?mode=${mode}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: p.json,
            });
            const b = (await r.json().catch(() => null)) as { ok?: boolean; checksum?: number } | null;
            return r.status === 200 && b?.ok === true && b?.checksum === p.expectedChecksum;
          },
        });
        const burst = await runHttpBurst({
          concurrency: 16,
          durationMs: 2500,
          requestFn: async () => {
            const r = await fetch(`${baseUrl}/echo/validate?mode=${mode}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: p.json,
            });
            const b = (await r.json().catch(() => null)) as { ok?: boolean; checksum?: number } | null;
            return r.status === 200 && b?.ok === true && b?.checksum === p.expectedChecksum;
          },
        });
        modeOut[tier] = { ...burst, payloadBytes: p.bytes };
        await trackStats();
      }
      validation[mode] = modeOut;
      const m200 = (modeOut['200b'] as { rps: number }).rps;
      const m10k = (modeOut['10kb'] as { rps: number }).rps;
      console.log(`  /echo/validate (${mode}): 200B=${m200} RPS, 10KB=${m10k} RPS`);
    }

    // 5. HMAC-SHA256 Webhook Verify (/webhooks/hmac, c=16)
    await runHttpBurst({
      concurrency: 16,
      durationMs: 600,
      requestFn: async (seq) => {
        const body = JSON.stringify({ event: 'chirp.webhook', seq });
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = await hmacSha256Header(webhookSecret, body);
        const r = await fetch(`${baseUrl}/webhooks/hmac`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-signature-256': sig, 'x-timestamp': ts, 'x-delivery-id': `w-${seq}` },
          body,
        });
        await r.arrayBuffer();
        return r.status === 202;
      },
    });
    const webhookHmac = await runHttpBurst({
      concurrency: 16,
      durationMs: 3000,
      requestFn: async (seq) => {
        const body = JSON.stringify({ event: 'chirp.webhook', seq });
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = await hmacSha256Header(webhookSecret, body);
        const r = await fetch(`${baseUrl}/webhooks/hmac`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-signature-256': sig, 'x-timestamp': ts, 'x-delivery-id': `b-${seq}` },
          body,
        });
        await r.arrayBuffer();
        return r.status === 202;
      },
    });
    await trackStats();
    console.log(`  /webhooks/hmac: ${webhookHmac.rps} RPS (p50=${webhookHmac.latencyMs.p50}ms, p99=${webhookHmac.latencyMs.p99}ms, err=${webhookHmac.errors})`);

    // 6. Live SSE Fan-Out (100 sockets, 10 broadcasts)
    const sseFanOut = await runSseFanOut(baseUrl, cname, 100, 10);
    await trackStats();
    console.log(`  SSE Fan-Out (100 sockets):`, sseFanOut.ok ? `${sseFanOut.eventsPerSec} ev/s, delta=${sseFanOut.deltaRssMiB} MiB (${sseFanOut.miBPer1kSockets} MiB/1k)` : `FAILED: ${sseFanOut.error}`);

    // 7. Microbenchmark (10,000 ops inside pinned 1-vCPU container)
    let micro: unknown = null;
    if (spec.id !== 'node24-raw-http') {
      const mRes = await docker([
        'run', '--rm',
        '--name', `spike-flyleaf-micro-${spec.id}`,
        '--cpus=1.0',
        '--cpuset-cpus=2',
        '--memory=4g',
        spec.image,
        ...spec.microCmd,
      ]);
      if (mRes.code === 0) {
        try {
          micro = JSON.parse(mRes.stdout.trim().split('\n').pop()!);
          console.log(`  Micro (10k ops):`, JSON.stringify(micro));
        } catch (e) {
          micro = { parseError: String(e), raw: mRes.stdout };
        }
      } else {
        micro = { error: mRes.stderr || mRes.stdout };
      }
    }

    return {
      id: spec.id,
      label: spec.label,
      image: spec.image,
      imageSizeMB: imageSize.mb,
      imageSizeMiB: imageSize.mib,
      coldStart,
      idleMemMiB,
      peakMemMiB: Number(peakMemMiB.toFixed(2)),
      peakCpuPct: Number(peakCpuPct.toFixed(2)),
      functionalOk,
      publicPing,
      protectedAuth: {
        ...protectedAuth,
        retentionPct,
      },
      validation,
      webhookHmac,
      sseFanOut,
      micro,
    };
  } finally {
    await docker(['rm', '-f', cname]);
  }
}

async function main() {
  const onlyArg = Deno.args.find((a) => a.startsWith('--only='))?.slice(7);
  const onlySet = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim())) : null;

  await cleanupAllSpike();
  await docker(['network', 'create', NET_NAME]);

  const existing = await Deno.readTextFile(OUT_FILE).catch(() => '');
  const doc = existing ? JSON.parse(existing) : { generatedAt: '', targets: {} };

  try {
    for (const spec of TARGETS) {
      if (onlySet && !onlySet.has(spec.id)) continue;
      doc.targets[spec.id] = await benchTarget(spec);
      doc.generatedAt = new Date().toISOString();
      await Deno.writeTextFile(OUT_FILE, JSON.stringify(doc, null, 2) + '\n');
    }
    console.log(`\nSaved benchmark results to ${OUT_FILE}`);
  } finally {
    await cleanupAllSpike();
  }
}

main().catch(async (err) => {
  console.error(err);
  await cleanupAllSpike();
  Deno.exit(1);
});
