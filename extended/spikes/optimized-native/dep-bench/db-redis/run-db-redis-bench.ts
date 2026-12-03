import {
  getSubsystemCpuPlan,
  runHttpBurst,
  startSidecarContainer,
  waitForHttp200,
} from '../../../../subsystems/shared/harness-lib.ts';
import { runS9 } from '../../../../subsystems/wave1/harness/s9-driver.ts';

const DOCKER_HOST = 'tcp://framework-bench-dind:2375';
const DIND_HOST = 'framework-bench-dind';
const IMAGE = 'spike-opt-db-redis:latest';
const NET = 'spike-opt-db-net';
const OUT_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/dep-bench-redis-pg.json';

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

const cpuPlan = getSubsystemCpuPlan();
const tempDir = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/.tmp-db';
await Deno.mkdir(tempDir, { recursive: true });
await docker(['network', 'rm', NET]);
await docker(['network', 'create', NET]);

const sidecars: string[] = [];
const results: Record<string, unknown> = { redis: {}, postgres: {} };

try {
  // 1. Start Redis 7 sidecar pinned to infra CPUs (4,5,12,13)
  const redisName = 'spike-opt-redis';
  sidecars.push(redisName);
  // Use raw docker run with explicit DOCKER_HOST so harness-lib's default doesn't interfere
  const rRun = await docker([
    'run', '-d',
    '--name', redisName,
    '--network', NET,
    '--network-alias', 'redis',
    `--cpus=${cpuPlan.infraCpus}`,
    `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
    '--memory=2g',
    '--memory-swap=2g',
    '--ulimit', 'nofile=65536:65536',
    'redis:7-alpine',
  ]);
  if (rRun.code !== 0) throw new Error(`redis start failed: ${rRun.stderr}`);

  // Wait for redis ping
  for (let i = 0; i < 40; i++) {
    const p = await docker(['exec', redisName, 'redis-cli', 'ping']);
    if (p.code === 0 && p.stdout.includes('PONG')) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  for (const mode of ['redis-5', 'redis-6']) {
    const cname = `spike-opt-${mode}`;
    await docker(['rm', '-f', cname]);
    const st = await docker([
      'run', '-d',
      '--name', cname,
      '--network', NET,
      `--cpus=${cpuPlan.appCpus}`,
      `--cpuset-cpus=${cpuPlan.appCpuSet}`,
      '--memory=2g',
      '--memory-swap=2g',
      '--ulimit', 'nofile=65536:65536',
      '-e', `DB_BENCH_MODE=${mode}`,
      '-e', 'REDIS_URL=redis://redis:6379',
      '-p', '0:8000',
      IMAGE,
    ]);
    if (st.code !== 0) throw new Error(`start ${cname} failed: ${st.stderr}`);
    try {
      const portRes = await docker(['port', cname, '8000/tcp']);
      const port = Number(portRes.stdout.trim().split(':').pop());
      const baseUrl = `http://${DIND_HOST}:${port}`;
      await waitForHttp200(`${baseUrl}/up`, 30_000);

      const modeOut: Record<string, unknown> = {};
      for (const path of ['/redis/get', '/redis/pipe16', '/redis/lua']) {
        const fn = async () => {
          const r = await fetch(`${baseUrl}${path}`);
          await r.arrayBuffer();
          return r.status === 200;
        };
        await runHttpBurst({ concurrency: 16, durationMs: 800, requestFn: fn });
        const b = await runHttpBurst({ concurrency: 16, durationMs: 2500, requestFn: fn });
        modeOut[path] = b;
        console.log(`  [${mode}] ${path}: ${b.rps} RPS (p50=${b.latencyMs.p50}ms, p99=${b.latencyMs.p99}ms)`);
      }
      (results.redis as Record<string, unknown>)[mode] = modeOut;
    } finally {
      await docker(['rm', '-f', cname]);
    }
  }
  await docker(['rm', '-f', redisName]);

  // 2. Start Postgres 18 sidecar pinned to infra CPUs (4,5,12,13)
  const pgName = 'spike-opt-pg18';
  sidecars.push(pgName);
  const pRun = await docker([
    'run', '-d',
    '--name', pgName,
    '--network', NET,
    '--network-alias', 'postgres',
    `--cpus=${cpuPlan.infraCpus}`,
    `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
    '--memory=4g',
    '--memory-swap=4g',
    '--ulimit', 'nofile=65536:65536',
    '-e', 'POSTGRES_USER=postgres',
    '-e', 'POSTGRES_PASSWORD=postgres',
    '-e', 'POSTGRES_DB=chirper',
    'postgres:18',
    '-c', 'max_connections=200',
  ]);
  if (pRun.code !== 0) throw new Error(`pg18 start failed: ${pRun.stderr}`);

  for (let i = 0; i < 60; i++) {
    const p = await docker(['exec', pgName, 'pg_isready', '-U', 'postgres', '-d', 'chirper']);
    if (p.code === 0) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  for (const mode of ['pg8', 'postgres4', 'postgres3', 'rust-ffi-pg']) {
    // Re-seed clean 1000 rows before each driver test for strict fairness
    const seedName = `spike-opt-seed-${mode}`;
    const seedRes = await docker([
      'run', '--rm',
      '--name', seedName,
      '--network', NET,
      '-e', 'DB_BENCH_MODE=pg8',
      '-e', 'DATABASE_URL=postgres://postgres:postgres@postgres:5432/chirper',
      IMAGE,
      'run', '-A', '--minimum-dependency-age=0', '--unstable-kv', '--unstable-no-legacy-abort', 'server.ts', 'seed',
    ]);
    if (seedRes.code !== 0) throw new Error(`seed for ${mode} failed: ${seedRes.stderr}\n${seedRes.stdout}`);

    const cname = `spike-opt-${mode}`;
    await docker(['rm', '-f', cname]);
    const st = await docker([
      'run', '-d',
      '--name', cname,
      '--network', NET,
      `--cpus=${cpuPlan.appCpus}`,
      `--cpuset-cpus=${cpuPlan.appCpuSet}`,
      '--memory=2g',
      '--memory-swap=2g',
      '--ulimit', 'nofile=65536:65536',
      '-e', `DB_BENCH_MODE=${mode}`,
      '-e', 'DATABASE_URL=postgres://postgres:postgres@postgres:5432/chirper',
      '-e', 'DB_MAX_CONNECTIONS=20',
      '-p', '0:8000',
      IMAGE,
    ]);
    if (st.code !== 0) throw new Error(`start ${cname} failed: ${st.stderr}`);
    try {
      const portRes = await docker(['port', cname, '8000/tcp']);
      const port = Number(portRes.stdout.trim().split(':').pop());
      const baseUrl = `http://${DIND_HOST}:${port}`;
      await waitForHttp200(`${baseUrl}/up`, 30_000);

      // Run exact Wave 1 S9 driver (with 3000ms per op so all 4 drivers finish in ~60s total)
      const s9 = await runS9({ baseUrl, concurrency: 16, bulkConcurrency: 4, durationMs: 3000 });
      (results.postgres as Record<string, unknown>)[mode] = s9;
      console.log(
        `  [${mode}] S9 PG:`,
        s9.ops.map((o) => `${o.op}=${o.rps} (${o.p50Ms}/${o.p99Ms}ms)`).join(' | '),
      );
    } finally {
      await docker(['rm', '-f', cname]);
    }
  }

  await Deno.writeTextFile(OUT_FILE, JSON.stringify(results, null, 2));
  console.log('\nSaved:', OUT_FILE);
} finally {
  for (const s of sidecars) await docker(['rm', '-f', s]);
  await docker(['network', 'rm', NET]);
  await Deno.remove(tempDir, { recursive: true }).catch(() => {});
}
