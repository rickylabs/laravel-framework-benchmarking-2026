import { join } from 'jsr:@std/path@^1';
import { runHttpBurst, waitForHttp200 } from '../../../subsystems/shared/harness-lib.ts';
import { analyzeProfile } from './analyze-cpuprof.ts';

const DOCKER_HOST = 'tcp://framework-bench-dind:2375';
const DIND_HOST = 'framework-bench-dind';
const IMAGE = 'spike-opt-prof:latest';
const NET = 'spike-opt-prof-net';
const OUT_DIR = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/profiles';

async function docker(args: string[], inherit = false) {
  const cmd = new Deno.Command('docker', {
    args,
    env: { ...Deno.env.toObject(), DOCKER_HOST },
    stdout: inherit ? 'inherit' : 'piped',
    stderr: inherit ? 'inherit' : 'piped',
  });
  const out = await cmd.output();
  return {
    code: out.code,
    stdout: out.stdout ? new TextDecoder().decode(out.stdout) : '',
    stderr: out.stderr ? new TextDecoder().decode(out.stderr) : '',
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

async function runCase(opts: {
  name: string;
  mode: 's8' | 's10';
  setup: (baseUrl: string) => Promise<{ fn: () => Promise<boolean> }>;
  warmupMs?: number;
  profileMs?: number;
}) {
  const cname = `spike-opt-prof-${opts.name}`;
  await docker(['rm', '-f', cname]);
  const start = await docker([
    'run', '-d',
    '--name', cname,
    '--network', NET,
    '--cpus=1.0',
    '--cpuset-cpus=2',
    '--memory=2g',
    '--memory-swap=2g',
    '--ulimit', 'nofile=65536:65536',
    '-e', `PROFILE_MODE=${opts.mode}`,
    '-p', '0:8000',
    IMAGE,
  ]);
  if (start.code !== 0) throw new Error(`start ${cname} failed: ${start.stderr}`);

  try {
    const portRes = await docker(['port', cname, '8000/tcp']);
    const hostPort = Number(portRes.stdout.trim().split(':').pop());
    const baseUrl = `http://${DIND_HOST}:${hostPort}`;
    await waitForHttp200(`${baseUrl}/up`, 30_000);

    const { fn } = await opts.setup(baseUrl);

    // Warmup JIT
    await runHttpBurst({ concurrency: 16, durationMs: opts.warmupMs ?? 1500, requestFn: fn });

    // Start V8 CPU profiler
    const st = await fetch(`${baseUrl}/__profile/start`, { method: 'POST' });
    await st.arrayBuffer();

    const t0 = performance.now();
    const burst = await runHttpBurst({
      concurrency: 16,
      durationMs: opts.profileMs ?? 3000,
      requestFn: fn,
    });
    const elapsedMs = performance.now() - t0;

    const stopRes = await fetch(`${baseUrl}/__profile/stop`, { method: 'POST' });
    const profileJson = await stopRes.json();

    await Deno.writeTextFile(
      join(OUT_DIR, `${opts.name}.cpuprofile`),
      JSON.stringify(profileJson),
    );
    const summary = analyzeProfile(profileJson, burst.requests - burst.errors, elapsedMs);
    await Deno.writeTextFile(
      join(OUT_DIR, `${opts.name}.summary.json`),
      JSON.stringify({ name: opts.name, burst, summary }, null, 2),
    );
    console.log(`\n=== Profile: ${opts.name} (${burst.rps} RPS, p50=${burst.latencyMs.p50}ms, p99=${burst.latencyMs.p99}ms) ===`);
    console.log('Categories:', summary.categoryBreakdown.slice(0, 8));
    console.log('Top self-time frames:', summary.topSelf.slice(0, 12));
    return { name: opts.name, burst, summary };
  } finally {
    await docker(['rm', '-f', cname]);
  }
}

await Deno.mkdir(OUT_DIR, { recursive: true });
await docker(['network', 'rm', NET]);
await docker(['network', 'create', NET]);

try {
  const results: Record<string, unknown> = {};

  results['s8_public'] = await runCase({
    name: 's8-public',
    mode: 's8',
    setup: async (baseUrl) => ({
      fn: async () => {
        const r = await fetch(`${baseUrl}/public/ping`);
        await r.arrayBuffer();
        return r.status === 200;
      },
    }),
  });

  results['s8_protected_jwt'] = await runCase({
    name: 's8-protected-jwt',
    mode: 's8',
    setup: async (baseUrl) => {
      const tokRes = await fetch(`${baseUrl}/auth/issue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sub: 'usr-bench-load', role: 'reader' }),
      });
      const { token } = await tokRes.json() as { token: string };
      return {
        fn: async () => {
          const r = await fetch(`${baseUrl}/protected/chirps`, {
            headers: { authorization: `Bearer ${token}` },
          });
          await r.arrayBuffer();
          return r.status === 200;
        },
      };
    },
  });

  const payload200b = buildPayload(1, 20);
  const payload10kb = buildPayload(62, 42);

  results['s10_custom_200b'] = await runCase({
    name: 's10-custom-200b',
    mode: 's10',
    setup: async (baseUrl) => ({
      fn: async () => {
        const r = await fetch(`${baseUrl}/echo/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload200b,
        });
        await r.arrayBuffer();
        return r.status === 200;
      },
    }),
  });

  results['s10_custom_10kb'] = await runCase({
    name: 's10-custom-10kb',
    mode: 's10',
    setup: async (baseUrl) => ({
      fn: async () => {
        const r = await fetch(`${baseUrl}/echo/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload10kb,
        });
        await r.arrayBuffer();
        return r.status === 200;
      },
    }),
  });

  results['wirerpc_200b'] = await runCase({
    name: 'wirerpc-200b',
    mode: 's10',
    setup: async (baseUrl) => ({
      fn: async () => {
        const r = await fetch(`${baseUrl}/api/v1/echo/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload200b,
        });
        await r.arrayBuffer();
        return r.status === 200;
      },
    }),
  });

  results['wirerpc_auth_get'] = await runCase({
    name: 'wirerpc-auth-get',
    mode: 's10',
    setup: async (baseUrl) => ({
      fn: async () => {
        const r = await fetch(`${baseUrl}/api/v1/chirps`, {
          headers: { authorization: 'Bearer tok-reader' },
        });
        await r.arrayBuffer();
        return r.status === 200;
      },
    }),
  });

  await Deno.writeTextFile(
    join(OUT_DIR, 'all-profiles-summary.json'),
    JSON.stringify(results, null, 2),
  );
} finally {
  await docker(['network', 'rm', NET]);
}
