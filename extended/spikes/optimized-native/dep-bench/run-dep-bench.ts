import { join } from 'jsr:@std/path@^1';
import { runHttpBurst, waitForHttp200 } from '../../../subsystems/shared/harness-lib.ts';

const DOCKER_HOST = 'tcp://framework-bench-dind:2375';
const DIND_HOST = 'framework-bench-dind';
const IMAGE = 'spike-opt-dep-bench:latest';
const NET = 'spike-opt-dep-net';
const OUT_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/dep-bench-router-orpc-val.json';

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

function buildPayload(itemCount: number, textPadLen: number) {
  const text = 'x'.repeat(textPadLen);
  return JSON.stringify({
    requestId: `req-${itemCount}-${textPadLen}`,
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
  });
}

async function runMode(
  mode: string,
  cases: Array<{ label: string; fn: (baseUrl: string) => Promise<boolean> }>,
) {
  const cname = `spike-opt-dep-${mode}`;
  await docker(['rm', '-f', cname]);
  const extraArgs = mode === 'hono-423'
    ? ['run', '-A', '--no-config', 'h423.ts']
    : [];
  const res = await docker([
    'run', '-d',
    '--name', cname,
    '--network', NET,
    '--cpus=1.0',
    '--cpuset-cpus=2',
    '--memory=2g',
    '--memory-swap=2g',
    '--ulimit', 'nofile=65536:65536',
    '-e', `BENCH_MODE=${mode}`,
    '-p', '0:8000',
    IMAGE,
    ...extraArgs,
  ]);
  if (res.code !== 0) throw new Error(`start ${cname} failed: ${res.stderr}`);

  try {
    const portRes = await docker(['port', cname, '8000/tcp']);
    const hostPort = Number(portRes.stdout.trim().split(':').pop());
    const baseUrl = `http://${DIND_HOST}:${hostPort}`;
    await waitForHttp200(`${baseUrl}/up`, 30_000);

    const out: Record<string, unknown> = {};
    for (const c of cases) {
      // Warmup
      await runHttpBurst({ concurrency: 16, durationMs: 800, requestFn: () => c.fn(baseUrl) });
      // Measure
      const burst = await runHttpBurst({ concurrency: 16, durationMs: 2500, requestFn: () => c.fn(baseUrl) });
      if (burst.errors > 0 || burst.requests === 0) {
        throw new Error(`Case ${mode}/${c.label} failed: reqs=${burst.requests}, errors=${burst.errors}`);
      }
      out[c.label] = burst;
      console.log(`  [${mode}] ${c.label}: ${burst.rps} RPS (p50=${burst.latencyMs.p50}ms, p99=${burst.latencyMs.p99}ms)`);
    }
    return out;
  } finally {
    await docker(['rm', '-f', cname]);
  }
}

const p200b = buildPayload(1, 20);
const p10kb = buildPayload(62, 42);
const p100kb = buildPayload(625, 42);

const getStatic = (path: string) => async (baseUrl: string) => {
  const r = await fetch(`${baseUrl}${path}`);
  await r.arrayBuffer();
  return r.status === 200;
};
const postJson = (path: string, body: string) => async (baseUrl: string) => {
  const r = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  await r.arrayBuffer();
  return r.status === 200;
};

await Deno.mkdir('/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native', { recursive: true });
await docker(['network', 'rm', NET]);
await docker(['network', 'create', NET]);

try {
  const results: Record<string, unknown> = { routers: {}, orpc: {}, validators: {} };

  console.log('=== Router Benchmarks (1 vCPU DinD, c=16) ===');
  for (const m of ['raw-map-rou3', 'rou3-only', 'hono-422', 'hono-423', 'hono-5rc']) {
    (results.routers as Record<string, unknown>)[m] = await runMode(m, [
      { label: 'static_ping', fn: getStatic('/public/ping') },
      { label: 'param_short', fn: getStatic('/items/42') },
      { label: 'param_nested', fn: getStatic('/users/acme/projects/99') },
    ]);
  }

  console.log('\n=== oRPC / wireRpc Benchmarks (1 vCPU DinD, c=16) ===');
  for (const m of ['orpc-netscript', 'orpc-117-full', 'orpc-117-optout']) {
    (results.orpc as Record<string, unknown>)[m] = await runMode(m, [
      { label: 'get_ping', fn: getStatic('/api/v1/ping') },
      { label: 'post_200b', fn: postJson('/api/v1/echo/validate', p200b) },
      { label: 'post_10kb', fn: postJson('/api/v1/echo/validate', p10kb) },
    ]);
  }

  console.log('\n=== Pure-TS Validator Benchmarks (1 vCPU DinD, c=16) ===');
  for (const m of ['val-zod4', 'val-tb1', 'val-tb034', 'val-compiled']) {
    (results.validators as Record<string, unknown>)[m] = await runMode(m, [
      { label: '200b', fn: postJson('/echo/validate', p200b) },
      { label: '10kb', fn: postJson('/echo/validate', p10kb) },
      { label: '100kb', fn: postJson('/echo/validate', p100kb) },
    ]);
  }

  await Deno.writeTextFile(OUT_FILE, JSON.stringify(results, null, 2));
  console.log('\nSaved:', OUT_FILE);
} finally {
  await docker(['network', 'rm', NET]);
}
