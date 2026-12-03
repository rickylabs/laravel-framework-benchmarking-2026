import { parseArgs } from 'jsr:@std/cli@^1.0.14/parse-args';
import { runHttpBurst, waitForHttp200 } from '../../../subsystems/shared/harness-lib.ts';
import { runS5 } from '../../../subsystems/wave1/harness/s5-driver.ts';
import { runS7 } from '../../../subsystems/wave1/harness/s7-driver.ts';
import { runS9 } from '../../../subsystems/wave1/harness/s9-driver.ts';
import { runS8 } from '../../../subsystems/wave2/harness/s8-driver.ts';

const DOCKER_HOST = 'tcp://framework-bench-dind:2375';
const DIND_HOST = 'framework-bench-dind';
const IMAGE = 'spike-opt-matrix:latest';
const PG_IMAGE = 'postgres:18';
const NET = 'spike-opt-matrix-net';
const OUT_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/matrix-results.json';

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
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

function parseMemMiB(memUsage: string): number | null {
  const first = memUsage.split('/')[0]?.trim() ?? '';
  const m = /^([0-9.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)$/i.exec(first);
  if (!m) return null;
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'b') return Number((val / (1024 * 1024)).toFixed(2));
  if (unit === 'kib' || unit === 'kb') return Number((val / 1024).toFixed(2));
  if (unit === 'mib' || unit === 'mb') return Number(val.toFixed(2));
  if (unit === 'gib' || unit === 'gb') return Number((val * 1024).toFixed(2));
  return null;
}

async function sampleRssMiB(cname: string): Promise<number | null> {
  const res = await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', cname]);
  if (res.code !== 0) return null;
  return parseMemMiB(res.stdout.trim());
}

async function ensureNetwork() {
  await docker(['network', 'create', NET]);
}

async function withAppContainer<T>(
  nameSuffix: string,
  env: Record<string, string>,
  fn: (baseUrl: string, cname: string) => Promise<T>,
): Promise<T> {
  const cname = `spike-opt-m-${nameSuffix}`;
  await docker(['rm', '-f', cname]);
  const envFlags: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    envFlags.push('-e', `${k}=${v}`);
  }
  const runRes = await docker([
    'run', '-d',
    '--name', cname,
    '--network', NET,
    '--cpus=1.0',
    '--cpuset-cpus=2',
    '--memory=2g',
    '--memory-swap=2g',
    '--ulimit', 'nofile=65536:65536',
    ...envFlags,
    '-p', '0:8000',
    IMAGE,
  ]);
  if (runRes.code !== 0) {
    throw new Error(`Failed starting ${cname}: ${runRes.stderr}`);
  }
  try {
    const portRes = await docker(['port', cname, '8000/tcp']);
    const hostPort = Number(portRes.stdout.trim().split(':').pop());
    const baseUrl = `http://${DIND_HOST}:${hostPort}`;
    await waitForHttp200(`${baseUrl}/up`, 30_000);
    return await fn(baseUrl, cname);
  } catch (err) {
    const logs = await docker(['logs', '--tail', '30', cname]);
    console.error(`Container ${cname} error logs:\n${logs.stdout}\n${logs.stderr}`);
    throw err;
  } finally {
    await docker(['rm', '-f', cname]);
  }
}

async function hmacSha256Header(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  const hex = Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

async function benchS6Webhook(baseUrl: string) {
  const secret = 'wave3-webhook-secret';
  const testPayload = JSON.stringify({ event: 'chirp.webhook', id: 1 });
  const nowSec = Math.floor(Date.now() / 1000);
  const validSig = await hmacSha256Header(secret, testPayload);

  const badSigRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-256': 'sha256=deadbeef',
      'x-timestamp': String(nowSec),
      'x-delivery-id': `dlv-bad-${nowSec}`,
    },
    body: testPayload,
  });
  await badSigRes.arrayBuffer();

  const staleTsRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-256': validSig,
      'x-timestamp': String(nowSec - 180),
      'x-delivery-id': `dlv-stale-${nowSec}`,
    },
    body: testPayload,
  });
  await staleTsRes.arrayBuffer();

  const dlvId = `dlv-idemp-${Date.now()}`;
  const firstRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-256': validSig,
      'x-timestamp': String(nowSec),
      'x-delivery-id': dlvId,
    },
    body: testPayload,
  });
  const firstBody = (await firstRes.json()) as { duplicate?: boolean };

  const replayRes = await fetch(`${baseUrl}/webhooks/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-256': validSig,
      'x-timestamp': String(nowSec),
      'x-delivery-id': dlvId,
    },
    body: testPayload,
  });
  const replayBody = (await replayRes.json()) as { duplicate?: boolean };

  const checksPassed =
    badSigRes.status === 401 &&
    staleTsRes.status === 401 &&
    firstRes.status === 202 &&
    firstBody.duplicate === false &&
    replayRes.status === 202 &&
    replayBody.duplicate === true;

  if (!checksPassed) {
    throw new Error(
      `S6 webhook check failed: bad=${badSigRes.status}, stale=${staleTsRes.status}, first=${firstRes.status}/${firstBody.duplicate}, replay=${replayRes.status}/${replayBody.duplicate}`,
    );
  }

  // Warmup
  await runHttpBurst({
    concurrency: 16,
    durationMs: 700,
    requestFn: async (seq) => {
      const body = JSON.stringify({ event: 'chirp.webhook', seq });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await hmacSha256Header(secret, body);
      const r = await fetch(`${baseUrl}/webhooks/ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature-256': sig,
          'x-timestamp': ts,
          'x-delivery-id': `dlv-warm-${ts}-${seq}`,
        },
        body,
      });
      await r.arrayBuffer();
      return r.status === 202;
    },
  });

  const webhookLoad = await runHttpBurst({
    concurrency: 16,
    durationMs: 3000,
    requestFn: async (seq) => {
      const body = JSON.stringify({ event: 'chirp.webhook', seq });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await hmacSha256Header(secret, body);
      const r = await fetch(`${baseUrl}/webhooks/ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature-256': sig,
          'x-timestamp': ts,
          'x-delivery-id': `dlv-burst-${ts}-${seq}`,
        },
        body,
      });
      await r.arrayBuffer();
      return r.status === 202;
    },
  });

  return { checksPassed, webhookLoad };
}

function buildS10Payloads() {
  const enc = new TextEncoder();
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
    '100kb': build(625, 42),
  };
}

async function benchS10(baseUrl: string) {
  const invalidRes = await fetch(`${baseUrl}/echo/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: '',
      author: { id: 1, username: 'a', verified: true },
      items: [{
        id: 1,
        text: 'bad',
        tags: [],
        metrics: { likes: 0, reposts: 0 },
        nested: { region: 'mars', flags: [] },
      }],
    }),
  });
  await invalidRes.arrayBuffer();
  const validationRejectOk = invalidRes.status === 400 || invalidRes.status === 422;
  if (!validationRejectOk) {
    throw new Error(`S10 invalid payload expected 400/422, got ${invalidRes.status}`);
  }

  const payloads = buildS10Payloads();
  const tiers: Record<string, unknown> = {};
  for (const tierName of ['200b', '10kb', '100kb'] as const) {
    const spec = payloads[tierName];
    // Warmup
    await runHttpBurst({
      concurrency: 16,
      durationMs: 600,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/echo/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: spec.json,
        });
        const b = (await r.json().catch(() => null)) as { ok?: boolean; checksum?: number } | null;
        return r.status === 200 && b?.ok === true && b?.checksum === spec.expectedChecksum;
      },
    });
    const burst = await runHttpBurst({
      concurrency: 16,
      durationMs: 2500,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/echo/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: spec.json,
        });
        const b = (await r.json().catch(() => null)) as { ok?: boolean; checksum?: number } | null;
        return r.status === 200 && b?.ok === true && b?.checksum === spec.expectedChecksum;
      },
    });
    if (burst.errors > 0 || burst.requests === 0) {
      throw new Error(`S10 ${tierName} failed: reqs=${burst.requests}, errors=${burst.errors}`);
    }
    tiers[tierName] = {
      ...burst,
      payloadBytes: spec.bytes,
      mbPerSec: Number(((burst.rps * spec.bytes) / (1024 * 1024)).toFixed(3)),
    };
  }
  return { validationRejectOk, tiers };
}

async function main() {
  const args = parseArgs(Deno.args, { string: ['only'] });
  const onlySet = args.only
    ? new Set(String(args.only).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
    : null;
  const want = (s: string) => !onlySet || onlySet.has(s);

  await ensureNetwork();
  const existing = (await Deno.readTextFile(OUT_FILE).catch(() => '')) || '{}';
  const results: Record<string, unknown> = JSON.parse(existing);
  results.generatedAt = new Date().toISOString();
  const save = async () => {
    results.generatedAt = new Date().toISOString();
    await Deno.writeTextFile(OUT_FILE, JSON.stringify(results, null, 2) + '\n');
  };

  try {

  // Micro crossing tax inside DinD 1-vCPU container
  if (want('micro')) {
    console.log('=== Micro: FFI & WASM boundary crossing tax (1 vCPU DinD) ===');
    const evalRes = await docker([
      'run', '--rm', '--cpus=1.0', '--cpuset-cpus=2', IMAGE,
      'eval', '--allow-ffi', '--allow-read',
      `
      const lib = Deno.dlopen('/app/libspike_native.so', {
        ffi_noop: { parameters: [], result: 'u32' },
        fnv1a_kernel: { parameters: ['u64'], result: 'u32' },
        fnv1a_async: { name: 'fnv1a_kernel', parameters: ['u64'], result: 'u32', nonblocking: true },
      });
      const { instance } = await WebAssembly.instantiate(await Deno.readFile('/app/spike_wasm.wasm'));
      const wnoop = instance.exports.wasm_noop;
      const jsNoop = () => 1;
      for (let i = 0; i < 10000; i++) { jsNoop(); lib.symbols.ffi_noop(); wnoop(); }
      const N = 200_000;
      const t0 = performance.now();
      let acc = 0;
      for (let i = 0; i < N; i++) acc ^= jsNoop();
      const t1 = performance.now();
      for (let i = 0; i < N; i++) acc ^= lib.symbols.ffi_noop();
      const t2 = performance.now();
      for (let i = 0; i < N; i++) acc ^= wnoop();
      const t3 = performance.now();
      const A = 10_000;
      const t4 = performance.now();
      for (let i = 0; i < A; i++) await lib.symbols.fnv1a_async(1n);
      const t5 = performance.now();
      console.log(JSON.stringify({
        jsNoopNs: Number((((t1 - t0) * 1e6) / N).toFixed(2)),
        ffiSyncNoopNs: Number((((t2 - t1) * 1e6) / N).toFixed(2)),
        wasmSyncNoopNs: Number((((t3 - t2) * 1e6) / N).toFixed(2)),
        ffiNonblockingNs: Number((((t5 - t4) * 1e6) / A).toFixed(1)),
        acc,
      }));
      lib.close();
      `,
    ]);
    if (evalRes.code === 0) {
      results.crossingTaxDinD = JSON.parse(evalRes.stdout.trim().split('\n').pop()!);
      console.log('  crossingTaxDinD:', results.crossingTaxDinD);
      await save();
    } else {
      console.error('Micro tax failed:', evalRes.stderr);
    }
  }

  if (want('s5')) {
    console.log('=== S5 Workers Matrix ===');
    const s5Out: Record<string, unknown> = {};
    for (const impl of ['pure-ts-pool', 'rust-wasm-pool', 'rust-ffi-nonblocking', 'rust-ffi-sync']) {
      console.log(`  Running S5 [${impl}]...`);
      s5Out[impl] = await withAppContainer(
        `s5-${impl}`,
        { SUBSYSTEM: 's5', IMPL: impl, WORKER_POOL_SIZE: '4' },
        async (baseUrl) =>
          await runS5({
            baseUrl,
            cpuConcurrency: 8,
            cpuIterations: 2_000_000,
            cpuDurationMs: 4000,
            ioTiers: [1, 8, 32, 128],
            ioDurationMs: 2000,
            ioDelayMs: 10,
          }),
      );
      const r = s5Out[impl] as { cpuSaturation: { jobsPerSec: number; upProbeJitterMs: { p99: number } } };
      console.log(`  -> [${impl}] cpu=${r.cpuSaturation.jobsPerSec} jobs/s, up_p99=${r.cpuSaturation.upProbeJitterMs.p99}ms`);
    }
    results.s5 = s5Out;
    await save();
  }

  if (want('s6')) {
    console.log('=== S6 Webhooks Matrix ===');
    const s6Out: Record<string, unknown> = {};
    for (const impl of ['pure-ts-webcrypto-cached', 'pure-ts-nodecrypto', 'rust-wasm', 'rust-ffi']) {
      console.log(`  Running S6 [${impl}]...`);
      s6Out[impl] = await withAppContainer(
        `s6-${impl}`,
        { SUBSYSTEM: 's6', IMPL: impl },
        async (baseUrl) => await benchS6Webhook(baseUrl),
      );
      const r = s6Out[impl] as { webhookLoad: { rps: number; latencyMs: { p50: number; p99: number } } };
      console.log(`  -> [${impl}] ${r.webhookLoad.rps} RPS (p50=${r.webhookLoad.latencyMs.p50}ms, p99=${r.webhookLoad.latencyMs.p99}ms)`);
    }
    results.s6 = s6Out;
    await save();
  }

  if (want('s7')) {
    console.log('=== S7 SSE Matrix ===');
    const s7Out: Record<string, unknown> = {};
    for (const impl of ['pure-ts-stream', 'pure-ts-rawtcp', 'rust-ffi-hub']) {
      console.log(`  Running S7 [${impl}]...`);
      s7Out[impl] = await withAppContainer(
        `s7-${impl}`,
        { SUBSYSTEM: 's7', IMPL: impl },
        async (baseUrl, cname) =>
          await runS7({
            baseUrl,
            tiers: [100, 1000, 2500],
            messagesPerTier: 10,
            sampleRssMiB: () => sampleRssMiB(cname),
          }),
      );
      const r = s7Out[impl] as {
        tiers: Array<{ subscribers: number; sustainedDeliveredEventsPerSec: number; miBPer1kSockets: number; deliveryLatencyMs: { p99: number } }>;
      };
      console.log(`  -> [${impl}] tiers=`, r.tiers.map((t) => `${t.subscribers}:${t.sustainedDeliveredEventsPerSec}ev/s(${t.miBPer1kSockets}MiB/1k,p99=${t.deliveryLatencyMs.p99}ms)`).join(' '));
    }
    results.s7 = s7Out;
    await save();
  }

  if (want('s8')) {
    console.log('=== S8 Auth Matrix ===');
    const s8Out: Record<string, unknown> = {};
    for (const impl of [
      'pure-ts-cached',
      'pure-ts-uncached-nodecrypto',
      'pure-ts-uncached-webcrypto',
      'rust-wasm-uncached',
      'rust-ffi-uncached',
    ]) {
      console.log(`  Running S8 [${impl}]...`);
      s8Out[impl] = await withAppContainer(
        `s8-${impl}`,
        { SUBSYSTEM: 's8', IMPL: impl },
        async (baseUrl) => await runS8({ baseUrl, concurrency: 16, durationMs: 3000 }),
      );
      const r = s8Out[impl] as {
        publicBaseline: { rps: number };
        protectedValid: { rps: number };
        authOverheadUs: number;
        throughputRetentionPct: number;
        passed: boolean;
      };
      console.log(`  -> [${impl}] public=${r.publicBaseline.rps}, protected=${r.protectedValid.rps} (${r.throughputRetentionPct}%, overhead=${r.authOverheadUs}us, passed=${r.passed})`);
    }
    results.s8 = s8Out;
    await save();
  }

  if (want('s9')) {
    console.log('=== S9 Postgres Matrix ===');
    const pgName = 'spike-opt-matrix-pg';
    await docker(['rm', '-f', pgName]);
    const pgRun = await docker([
      'run', '-d',
      '--name', pgName,
      '--network', NET,
      '--cpus=4.0',
      '--cpuset-cpus=4,5,12,13',
      '--memory=2g',
      '-e', 'POSTGRES_USER=bench',
      '-e', 'POSTGRES_PASSWORD=bench',
      '-e', 'POSTGRES_DB=bench',
      PG_IMAGE,
      '-c', 'max_connections=200',
    ]);
    if (pgRun.code !== 0) throw new Error(`Failed starting PG: ${pgRun.stderr}`);

    try {
      for (let i = 0; i < 40; i++) {
        const ready = await docker(['exec', pgName, 'pg_isready', '-U', 'bench', '-d', 'bench']);
        if (ready.code === 0) break;
        await new Promise((r) => setTimeout(r, 500));
      }

      const pgUrl = `postgres://bench:bench@${pgName}:5432/bench`;
      const s9Out: Record<string, unknown> = {};
      for (const impl of ['pg-v8', 'postgres-4', 'rust-ffi-pg']) {
        // Reset database rows > 1000 before each driver for exact apples-to-apples table size!
        await docker([
          'exec', pgName, 'psql', '-U', 'bench', '-d', 'bench', '-c',
          `DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='chirps') THEN DELETE FROM "chirps" WHERE id > 1000; UPDATE "chirps" SET counter = 0 WHERE id = 1; PERFORM setval(pg_get_serial_sequence('chirps', 'id'), 1000, true); END IF; END $$;`,
        ]);
        await docker([
          'exec', pgName, 'psql', '-U', 'bench', '-d', 'bench', '-c',
          `DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='chirps') THEN ANALYZE "chirps"; END IF; END $$;`,
        ]);
        await docker([
          'exec', pgName, 'psql', '-U', 'bench', '-d', 'bench', '-c',
          `VACUUM (FULL, ANALYZE) "chirps";`,
        ]);
        console.log(`  Running S9 [${impl}]...`);
        s9Out[impl] = await withAppContainer(
          `s9-${impl}`,
          { SUBSYSTEM: 's9', IMPL: impl, DATABASE_URL: pgUrl, DB_POOL_SIZE: '20' },
          async (baseUrl) =>
            await runS9({ baseUrl, concurrency: 16, bulkConcurrency: 4, durationMs: 3500 }),
        );
        const r = s9Out[impl] as { ops: Array<{ op: string; rps: number; p99Ms: number }> };
        console.log(`  -> [${impl}]`, r.ops.map((o) => `${o.op}=${o.rps}rps(p99=${o.p99Ms}ms)`).join(', '));
      }
      results.s9 = s9Out;
      await save();
    } finally {
      await docker(['rm', '-f', pgName]);
    }
  }

  if (want('s10')) {
    console.log('=== S10 Validation + Serde Matrix ===');
    const s10Out: Record<string, unknown> = {};
    for (const impl of [
      'pure-ts-zod4',
      'pure-ts-typebox',
      'pure-ts-handcompiled',
      'rust-wasm',
      'rust-ffi',
    ]) {
      console.log(`  Running S10 [${impl}]...`);
      s10Out[impl] = await withAppContainer(
        `s10-${impl}`,
        { SUBSYSTEM: 's10', IMPL: impl },
        async (baseUrl) => await benchS10(baseUrl),
      );
      const r = s10Out[impl] as { tiers: Record<string, { rps: number }> };
      console.log(`  -> [${impl}] 200b=${r.tiers['200b'].rps}, 10kb=${r.tiers['10kb'].rps}, 100kb=${r.tiers['100kb'].rps}`);
    }
    results.s10 = s10Out;
    await save();
  }

  await save();
  console.log(`Saved matrix results to ${OUT_FILE}`);
  } finally {
    await docker(['network', 'rm', NET]);
  }
}

main().catch((err) => {
  console.error(err);
  Deno.exit(1);
});
