import { parseArgs } from 'jsr:@std/cli@^1.0.14/parse-args';
import { waitForHttp200 } from '../../../subsystems/shared/harness-lib.ts';

const DOCKER_HOST = 'tcp://framework-bench-dind:2375';
const DIND_HOST = 'framework-bench-dind';
const NET = 'spike-opt-ent-net';
const PG_NAME = 'spike-opt-ent-pg';
const REDIS_NAME = 'spike-opt-ent-redis';
const PROXY_NAME = 'spike-opt-ent-proxy';
const CHIRPS_NAME = 'spike-opt-ent-chirps';
const BFF_NAME = 'spike-opt-ent-bff';
const K6_NAME = 'spike-opt-ent-k6';

const SOURCE_IMAGE = 'spike-opt-ent-source:latest';
const COMPILED_IMAGE = 'spike-opt-ent-compiled:latest';
const SLO_MIXED_JS = '/home/agent/projects/laravel-framework-benchmarking-2026/extended/enterprise/k6/slo-mixed.js';
const OUT_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/optimized-native/stage3-enterprise.json';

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

function parseMemMiB(raw: string): number | null {
  const first = raw.split('/')[0]?.trim() ?? '';
  const m = /^([0-9.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)$/i.exec(first);
  if (!m) return null;
  const val = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u === 'b') return Number((val / (1024 * 1024)).toFixed(2));
  if (u === 'kib' || u === 'kb') return Number((val / 1024).toFixed(2));
  if (u === 'mib' || u === 'mb') return Number(val.toFixed(2));
  if (u === 'gib' || u === 'gb') return Number((val * 1024).toFixed(2));
  return null;
}

async function getImageSizeMB(img: string): Promise<number> {
  const res = await docker(['image', 'inspect', img, '--format', '{{.Size}}']);
  if (res.code !== 0) throw new Error(`inspect ${img} failed: ${res.stderr}`);
  return Number((Number(res.stdout.trim()) / (1024 * 1024)).toFixed(2));
}

async function getContainerRss(cname: string): Promise<number | null> {
  const res = await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', cname]);
  if (res.code !== 0) return null;
  return parseMemMiB(res.stdout.trim());
}

async function getPublishedPort(cname: string, innerPort: number): Promise<number> {
  const res = await docker(['port', cname, `${innerPort}/tcp`]);
  if (res.code !== 0) throw new Error(`docker port ${cname}:${innerPort} failed`);
  return Number(res.stdout.trim().split(':').pop());
}

async function cleanupAll() {
  const names = [K6_NAME, BFF_NAME, CHIRPS_NAME, PROXY_NAME, REDIS_NAME, PG_NAME];
  await docker(['rm', '-f', ...names]);
  await docker(['network', 'rm', NET]);
}

async function startInfra() {
  await cleanupAll();
  const net = await docker(['network', 'create', NET]);
  if (net.code !== 0) throw new Error(`network create failed: ${net.stderr}`);

  const pgRes = await docker([
    'run', '-d',
    '--name', PG_NAME,
    '--network', NET,
    '--network-alias', 'db',
    '--cpus=4.0',
    '--cpuset-cpus=4,5,12,13',
    '--memory=4g',
    '--memory-swap=4g',
    '-e', 'POSTGRES_USER=postgres',
    '-e', 'POSTGRES_PASSWORD=postgres',
    '-e', 'POSTGRES_DB=chirper',
    'postgres:18',
    '-c', 'max_connections=250',
  ]);
  if (pgRes.code !== 0) throw new Error(`PG start failed: ${pgRes.stderr}`);

  const redisRes = await docker([
    'run', '-d',
    '--name', REDIS_NAME,
    '--network', NET,
    '--network-alias', 'redis',
    '--cpus=4.0',
    '--cpuset-cpus=4,5,12,13',
    '--memory=2g',
    '--memory-swap=2g',
    'redis:7-alpine',
    'redis-server', '--save', '', '--appendonly', 'no',
  ]);
  if (redisRes.code !== 0) throw new Error(`Redis start failed: ${redisRes.stderr}`);

  for (let i = 0; i < 40; i++) {
    const r1 = await docker(['exec', PG_NAME, 'pg_isready', '-U', 'postgres', '-d', 'chirper']);
    const r2 = await docker(['exec', REDIS_NAME, 'redis-cli', 'ping']);
    if (r1.code === 0 && r2.stdout.includes('PONG')) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  const proxyRes = await docker([
    'run', '-d',
    '--name', PROXY_NAME,
    '--network', NET,
    '--network-alias', 'proxy',
    '--cpus=2.0',
    '--cpuset-cpus=6,14',
    '--memory=1g',
    '--memory-swap=1g',
    '--ulimit', 'nofile=65536:65536',
    '-e', `CHIRPS_1_UPSTREAM=${CHIRPS_NAME}:8000`,
    '-e', `CHIRPS_2_UPSTREAM=${CHIRPS_NAME}:8000`,
    '-e', `FEED_BFF_UPSTREAM=${BFF_NAME}:8000`,
    '-p', '0:8080',
    'chirper-enterprise-proxy:latest',
  ]);
  if (proxyRes.code !== 0) throw new Error(`Proxy start failed: ${proxyRes.stderr}`);
  return await getPublishedPort(PROXY_NAME, 8080);
}

async function startAppPair(opts: {
  image: string;
  vcpus: 1 | 4;
  clusterWorkers: number;
  skipMigrate?: boolean;
}) {
  await docker(['rm', '-f', BFF_NAME, CHIRPS_NAME]);
  const cpus = `${opts.vcpus}.0`;
  const cpuSet = opts.vcpus === 1 ? '2' : '2,3,10,11';
  const dbUrl = `postgres://postgres:postgres@${PG_NAME}:5432/chirper`;
  const redisUrl = `redis://${REDIS_NAME}:6379`;

  const cRes = await docker([
    'run', '-d',
    '--name', CHIRPS_NAME,
    '--network', NET,
    '--cpus', cpus,
    '--cpuset-cpus', cpuSet,
    '--memory=2g',
    '--memory-swap=2g',
    '--ulimit', 'nofile=65536:65536',
    '-e', 'SERVICE_ROLE=chirps',
    '-e', 'SERVICE_NAME=chirps-service',
    '-e', `CLUSTER_WORKERS=${opts.clusterWorkers}`,
    '-e', `DATABASE_URL=${dbUrl}`,
    '-e', `REDIS_URL=${redisUrl}`,
    '-e', `DB_MAX_CONNECTIONS=${Math.max(8, Math.floor(24 / opts.clusterWorkers))}`,
    '-e', 'QUOTA_MAX_REQUESTS=1000000',
    '-e', 'QUOTA_WINDOW_SECONDS=60',
    '-e', `SKIP_MIGRATE=${opts.skipMigrate ? '1' : '0'}`,
    '-p', '0:8000',
    opts.image,
  ]);
  if (cRes.code !== 0) throw new Error(`Chirps start failed: ${cRes.stderr}`);

  const bRes = await docker([
    'run', '-d',
    '--name', BFF_NAME,
    '--network', NET,
    '--cpus', cpus,
    '--cpuset-cpus', cpuSet,
    '--memory=2g',
    '--memory-swap=2g',
    '--ulimit', 'nofile=65536:65536',
    '-e', 'SERVICE_ROLE=bff',
    '-e', 'SERVICE_NAME=feed-bff',
    '-e', `CLUSTER_WORKERS=${opts.clusterWorkers}`,
    '-e', `REDIS_URL=${redisUrl}`,
    '-e', `CHIRPS_SERVICE_URL=http://${CHIRPS_NAME}:8000`,
    '-p', '0:8000',
    opts.image,
  ]);
  if (bRes.code !== 0) throw new Error(`BFF start failed: ${bRes.stderr}`);

  const [cPort, bPort] = await Promise.all([
    getPublishedPort(CHIRPS_NAME, 8000),
    getPublishedPort(BFF_NAME, 8000),
  ]);
  await Promise.all([
    waitForHttp200(`http://${DIND_HOST}:${cPort}/up`, 30_000),
    waitForHttp200(`http://${DIND_HOST}:${bPort}/up`, 30_000),
  ]);
  await docker(['exec', PROXY_NAME, 'nginx', '-s', 'reload']);
  return { cPort, bPort };
}

async function measureFootprintAndColdStart(image: string, proxyPort: number) {
  // Ensure seeded before cold-start timing
  await startAppPair({ image, vcpus: 1, clusterWorkers: 1, skipMigrate: false });
  await new Promise((r) => setTimeout(r, 1500));
  const [chirpsIdleMiB, bffIdleMiB] = await Promise.all([
    getContainerRss(CHIRPS_NAME),
    getContainerRss(BFF_NAME),
  ]);
  const cPort = await getPublishedPort(CHIRPS_NAME, 8000);
  const nativeProbe = await fetch(`http://${DIND_HOST}:${cPort}/api/v1/native-probe`).then((r) => r.json());

  // Verify basic contract via proxy before cold starts
  const feedRes = await fetch(`http://${DIND_HOST}:${proxyPort}/api/v1/feed?page=1`);
  if (feedRes.status !== 200 || feedRes.headers.get('x-served-by')?.toLowerCase() !== 'feed-bff') {
    throw new Error(`Feed contract sanity check failed: status=${feedRes.status}`);
  }
  await feedRes.arrayBuffer();

  const coldTrialsMs: number[] = [];
  for (let i = 0; i < 5; i++) {
    await docker(['stop', '-t', '2', BFF_NAME, CHIRPS_NAME]);
    const t0 = performance.now();
    await Promise.all([docker(['start', CHIRPS_NAME]), docker(['start', BFF_NAME])]);
    const [cp, bp] = await Promise.all([
      getPublishedPort(CHIRPS_NAME, 8000),
      getPublishedPort(BFF_NAME, 8000),
    ]);
    await docker(['exec', PROXY_NAME, 'nginx', '-s', 'reload']);
    await Promise.all([
      waitForHttp200(`http://${DIND_HOST}:${cp}/up`, 20_000),
      waitForHttp200(`http://${DIND_HOST}:${bp}/up`, 20_000),
      waitForHttp200(`http://${DIND_HOST}:${proxyPort}/api/v1/feed?page=1`, 20_000),
    ]);
    coldTrialsMs.push(Math.round(performance.now() - t0));
  }
  const sorted = [...coldTrialsMs].sort((a, b) => a - b);
  return {
    imageSizeMB: await getImageSizeMB(image),
    idleMemoryMiB: {
      chirps: chirpsIdleMiB,
      bff: bffIdleMiB,
      combined: chirpsIdleMiB && bffIdleMiB ? Number((chirpsIdleMiB + bffIdleMiB).toFixed(2)) : null,
    },
    coldStartMs: {
      trials: coldTrialsMs,
      min: sorted[0],
      p50: sorted[Math.floor(sorted.length / 2)],
      max: sorted[sorted.length - 1],
    },
    nativeProbe,
  };
}

async function runK6SloPoint(rps: number, duration: string, runTag: string) {
  await docker(['rm', '-f', K6_NAME]);
  const cRes = await docker([
    'create',
    '--name', K6_NAME,
    '--network', NET,
    '--cpus=2.0',
    '--cpuset-cpus=7,15',
    '--memory=4g',
    '--memory-swap=4g',
    '--ulimit', 'nofile=65536:65536',
    '-e', 'BASE_URL=http://proxy:8080',
    '-e', `TARGET_RPS=${rps}`,
    '-e', `DURATION=${duration}`,
    '-e', 'READER_TOKEN=tok-reader',
    '-e', 'WRITER_TOKEN=tok-writer',
    '-e', 'WRITER2_TOKEN=tok-writer-2',
    '-e', `RUN_ID=${runTag}`,
    '--entrypoint', 'k6',
    'chirper-k6:latest',
    'run', '--quiet', '--no-color', '--log-output', 'none',
    '--summary-mode', 'full',
    '--summary-trend-stats=avg,min,med,max,p(90),p(95),p(99),p(99.9)',
    '--summary-export=/tmp/summary.json',
    '/tmp/slo-mixed.js',
  ]);
  if (cRes.code !== 0) throw new Error(`k6 create failed: ${cRes.stderr}`);

  const tmpOut = await Deno.makeTempFile({ suffix: '.json' });
  try {
    const cpIn = await docker(['cp', SLO_MIXED_JS, `${K6_NAME}:/tmp/slo-mixed.js`]);
    if (cpIn.code !== 0) throw new Error(`docker cp k6 script failed: ${cpIn.stderr}`);

    const startRes = await docker(['start', '-a', K6_NAME]);
    // Note: k6 exits non-zero (99) if SLO threshold breaches; summary.json is still exported!
    const cpOut = await docker(['cp', `${K6_NAME}:/tmp/summary.json`, tmpOut]);
    if (cpOut.code !== 0) {
      throw new Error(`k6 summary export failed (exit=${startRes.code}): ${startRes.stderr}\n${startRes.stdout}`);
    }
    const raw = JSON.parse(await Deno.readTextFile(tmpOut)) as {
      metrics?: Record<string, Record<string, unknown> & { values?: Record<string, number> }>;
    };
    const metricVals = (name: string): Record<string, number> => {
      const m = raw.metrics?.[name];
      if (!m) return {};
      if (m.values && typeof m.values === 'object') return m.values;
      return m as unknown as Record<string, number>;
    };

    const reqVals = metricVals('http_reqs');
    const durVals = metricVals('http_req_duration');
    const dropVals = metricVals('dropped_iterations');
    const errRateVals = metricVals('unexpected_error_rate');
    const errCntVals = metricVals('unexpected_errors');
    const hitVals = metricVals('cache_hits');
    const missVals = metricVals('cache_misses');

    const reqCount = reqVals['count'] ?? 0;
    const dropped = dropVals['count'] ?? 0;
    const achievedRps = Number((reqVals['rate'] ?? 0).toFixed(2));
    const p50Ms = Number((durVals['med'] ?? 0).toFixed(2));
    const p95Ms = Number((durVals['p(95)'] ?? 0).toFixed(2));
    const p99Ms = Number((durVals['p(99)'] ?? 0).toFixed(2));
    const errRate = Number((errRateVals['rate'] ?? 0).toFixed(6));
    const unexpectedErrors = errCntVals['count'] ?? 0;
    const deliveryRatio = Number((reqCount / Math.max(1, reqCount + dropped)).toFixed(4));
    const hits = hitVals['count'] ?? 0;
    const misses = missVals['count'] ?? 0;

    // Wait briefly for batched outbox drain & check pending count
    let pendingOutbox = 0;
    let auditCount = 0;
    const drainStart = performance.now();
    for (let i = 0; i < 60; i++) {
      const q = await docker([
        'exec', PG_NAME, 'psql', '-U', 'postgres', '-d', 'chirper', '-tAc',
        `SELECT (SELECT COUNT(*) FROM netscript_command_outbox WHERE published_at IS NULL AND terminal_at IS NULL), (SELECT COUNT(*) FROM audit_log);`,
      ]);
      const [pStr, aStr] = q.stdout.trim().split('|');
      pendingOutbox = Number(pStr ?? 0);
      auditCount = Number(aStr ?? 0);
      if (pendingOutbox === 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const outboxDrainMs = Math.round(performance.now() - drainStart);

    const passed =
      startRes.code === 0 &&
      p99Ms < 100 &&
      errRate < 0.001 &&
      deliveryRatio >= 0.98 &&
      pendingOutbox === 0;

    return {
      targetRps: rps,
      duration,
      achievedRps,
      reqCount,
      dropped,
      deliveryRatio,
      p50Ms,
      p95Ms,
      p99Ms,
      unexpectedErrorRate: errRate,
      unexpectedErrors,
      cacheHits: hits,
      cacheMisses: misses,
      pendingOutboxAfterDrain: pendingOutbox,
      auditLogCount: auditCount,
      outboxDrainMs,
      k6ExitCode: startRes.code,
      passed,
    };
  } finally {
    await Deno.remove(tmpOut).catch(() => {});
    await docker(['rm', '-f', K6_NAME]);
  }
}

async function resetDbAndRedis() {
  await docker([
    'exec', PG_NAME, 'psql', '-U', 'postgres', '-d', 'chirper', '-c',
    `DO $$ BEGIN
      IF to_regclass('public.chirps') IS NOT NULL THEN
        TRUNCATE "idempotency_records", "netscript_command_outbox", "audit_log", "stream_events", "revoked_tokens" RESTART IDENTITY;
        DELETE FROM "chirps" WHERE id > 200;
        PERFORM setval(pg_get_serial_sequence('chirps', 'id'), 200, true);
      END IF;
    END $$;`,
  ]);
  await docker([
    'exec', PG_NAME, 'psql', '-U', 'postgres', '-d', 'chirper', '-c',
    `VACUUM (FULL, ANALYZE);`,
  ]);
  await docker(['exec', REDIS_NAME, 'redis-cli', 'FLUSHALL']);
}

async function sweepRps(
  image: string,
  vcpus: 1 | 4,
  clusterWorkers: number,
  candidates: number[],
  duration: string,
  proxyPort: number,
) {
  await resetDbAndRedis();
  await startAppPair({ image, vcpus, clusterWorkers, skipMigrate: false });
  // Warmup cache & JIT
  await runK6SloPoint(Math.min(100, candidates[0]), '5s', `warm-v${vcpus}`);

  const points: Array<Awaited<ReturnType<typeof runK6SloPoint>>> = [];
  let maxPassingRps = 0;
  for (const rps of candidates) {
    console.log(`  [vCPU=${vcpus}, workers=${clusterWorkers}, img=${image}] probing ${rps} RPS (${duration})...`);
    const pt = await runK6SloPoint(rps, duration, `v${vcpus}-w${clusterWorkers}-r${rps}`);
    const [cMem, bMem] = await Promise.all([getContainerRss(CHIRPS_NAME), getContainerRss(BFF_NAME)]);
    console.log(
      `    -> achieved=${pt.achievedRps} RPS, p50=${pt.p50Ms}ms, p99=${pt.p99Ms}ms, err=${pt.unexpectedErrorRate}, deliv=${pt.deliveryRatio}, outboxLeft=${pt.pendingOutboxAfterDrain}, mem=${bMem}+${cMem}MiB, PASS=${pt.passed}`,
    );
    points.push(Object.assign(pt, { rssMiB: { bff: bMem, chirps: cMem } }));
    if (pt.passed) {
      maxPassingRps = rps;
    } else {
      break;
    }
  }
  return { vcpus, clusterWorkers, image, maxPassingRps, points, proxyPort };
}

async function main() {
  const args = parseArgs(Deno.args, { string: ['duration'] });
  const duration = String(args.duration ?? '15s');

  try {
    const proxyPort = await startInfra();

    console.log('=== 1. Footprint & Cold Start: Source vs Compiled ===');
    const sourceFootprint = await measureFootprintAndColdStart(SOURCE_IMAGE, proxyPort);
    console.log('  sourceFootprint:', JSON.stringify(sourceFootprint));
    const compiledFootprint = await measureFootprintAndColdStart(COMPILED_IMAGE, proxyPort);
    console.log('  compiledFootprint:', JSON.stringify(compiledFootprint));

    console.log('=== 2. 1-vCPU SLO Sweep (Combined Optimized + FFI, Source) ===');
    const vcpu1Source = await sweepRps(
      SOURCE_IMAGE,
      1,
      1,
      [200, 400, 600, 800, 1000, 1200, 1400, 1600, 1800, 2000],
      duration,
      proxyPort,
    );

    console.log('=== 3. 1-vCPU SLO Sweep (Compiled Binary + libspike_native.so) ===');
    const compBase = Math.max(800, vcpu1Source.maxPassingRps || 1200);
    const compCandidates = Array.from(
      new Set([
        Math.max(800, compBase - 600),
        Math.max(1000, compBase - 400),
        Math.max(1200, compBase - 200),
        compBase,
        compBase + 200,
      ]),
    ).sort((a, b) => a - b);
    const vcpu1Compiled = await sweepRps(
      COMPILED_IMAGE,
      1,
      1,
      compCandidates,
      duration,
      proxyPort,
    );

    console.log('=== 4. 4-vCPU SLO Sweep (Cluster 4+4 workers reusePort + FFI, Source) ===');
    const vcpu4Cluster = await sweepRps(
      SOURCE_IMAGE,
      4,
      4,
      [400, 800, 1200, 1600, 2000, 2400, 2800, 3200, 3600, 4000, 4400],
      duration,
      proxyPort,
    );

    console.log('=== 5. 4-vCPU Single-Worker Control (Cluster OFF, workers=1) ===');
    const vcpu4Single = await sweepRps(
      SOURCE_IMAGE,
      4,
      1,
      [400, 800, 1200, 1600, 2000, 2400],
      duration,
      proxyPort,
    );

    const out = {
      generatedAt: new Date().toISOString(),
      durationPerStep: duration,
      footprint: { source: sourceFootprint, compiled: compiledFootprint },
      slo: {
        vcpu1Source,
        vcpu1Compiled,
        vcpu4Cluster,
        vcpu4Single,
      },
    };
    await Deno.writeTextFile(OUT_FILE, JSON.stringify(out, null, 2) + '\n');
    console.log(`Saved Stage 3 results to ${OUT_FILE}`);
  } finally {
    await cleanupAll();
  }
}

main().catch((err) => {
  console.error(err);
  Deno.exit(1);
});
