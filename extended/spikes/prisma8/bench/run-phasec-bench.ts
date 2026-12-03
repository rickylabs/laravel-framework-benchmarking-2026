import { join } from 'jsr:@std/path@1';
import { analyzeRunDir, percentile } from '../../../../harness/analyze.ts';
import { runCmd, waitForDb } from '../../../../harness/docker.ts';
import {
  cleanupSpikeResources,
  DIND_HOSTNAME,
  getImageMetrics,
  sampleContainers,
  SPIKE_PREFIX,
} from './common.ts';

const OUT_DIR = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/prisma8';
const PG_IMAGE = 'postgres:18';
const PROXY_IMAGE = 'chirper-proxy:latest';
const K6_IMAGE = 'chirper-k6:latest';

async function rawHttpGetStatus(
  hostname: string,
  port: number,
  pathWithQuery: string,
  hostHeader: string,
  timeoutMs = 2000,
): Promise<number> {
  let conn: Deno.TcpConn | null = null;
  const timer = setTimeout(() => {
    try { conn?.close(); } catch { /* ignore */ }
  }, timeoutMs);
  try {
    conn = await Deno.connect({ hostname, port });
    const req = new TextEncoder().encode(
      `GET ${pathWithQuery} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
    );
    let sent = 0;
    while (sent < req.length) sent += await conn.write(req.subarray(sent));
    const buf = new Uint8Array(1024);
    const dec = new TextDecoder();
    let acc = '';
    while (true) {
      const n = await conn.read(buf);
      if (n === null) break;
      acc += dec.decode(buf.subarray(0, n));
      const nl = acc.indexOf('\r\n');
      if (nl !== -1) {
        const m = acc.slice(0, nl).match(/^HTTP\/\d\.\d\s+(\d{3})\b/);
        return m ? Number.parseInt(m[1], 10) : 0;
      }
      if (acc.length > 4096) break;
    }
    return 0;
  } finally {
    clearTimeout(timer);
    try { conn?.close(); } catch { /* ignore */ }
  }
}

async function waitForColdstart200(host: string, port: number, path: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const code = await rawHttpGetStatus(host, port, path, 'proxy', 1000);
      if (code === 200) return;
    } catch {
      // retry immediately
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Coldstart timeout waiting for ${host}:${port}${path}`);
}

function summarizeMs(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    p05: Math.round(percentile(sorted, 5) ?? 0),
    p50: Math.round(percentile(sorted, 50) ?? 0),
    p95: Math.round(percentile(sorted, 95) ?? 0),
    p99: Math.round(percentile(sorted, 99) ?? 0),
    min: Math.round(sorted[0] ?? 0),
    max: Math.round(sorted[sorted.length - 1] ?? 0),
    mean: Number(mean.toFixed(1)),
  };
}

async function benchColdStartForImage(
  label: string,
  image: string,
  trials: number,
  hostPort: number,
) {
  const suffix = `cs-${Date.now().toString(36)}`;
  const netName = `${SPIKE_PREFIX}-${suffix}-net`;
  const dbCont = `${SPIKE_PREFIX}-${suffix}-db`;
  const dbUrl = 'postgresql://postgres:chirper@db:5432/chirper';
  const img = await getImageMetrics(image);

  const rawTotalMs: number[] = [];
  const rawAfterRunMs: number[] = [];
  const warmMs: number[] = [];

  try {
    await runCmd(['docker', 'network', 'create', netName]);
    const dbRun = await runCmd([
      'docker', 'run', '-d',
      '--name', dbCont,
      '--network', netName,
      '--network-alias', 'db',
      '--cpus=4.0', '--cpuset-cpus=4,5,12,13',
      '--memory=4g', '--memory-swap=4g',
      '-e', 'POSTGRES_PASSWORD=chirper',
      '-e', 'POSTGRES_DB=chirper',
      PG_IMAGE,
    ]);
    if (dbRun.code !== 0) throw new Error(dbRun.stderr);
    await waitForDb(dbCont, 'postgres', 'chirper', 'chirper');

    const migrateArgs = image.includes('compiled')
      ? ['migrate']
      : ['deno', 'run', '-A', '--no-check', '--unstable-no-legacy-abort', 'src/main.ts', 'migrate'];
    const mig = await runCmd([
      'docker', 'run', '--rm',
      '--network', netName,
      '--name', `${SPIKE_PREFIX}-${suffix}-mig`,
      '--cpus=2.0', '--cpuset-cpus=4,5',
      '-e', `DATABASE_URL=${dbUrl}`,
      image, ...migrateArgs,
    ]);
    if (mig.code !== 0) throw new Error(`Migrate failed: ${mig.stderr}`);

    for (let i = 1; i <= trials; i++) {
      const cont = `${SPIKE_PREFIX}-${suffix}-app-${i}`;
      const path = `/up?trial=${i}`;
      const t0 = performance.now();
      try {
        const res = await runCmd([
          'docker', 'run', '-d',
          '--name', cont,
          '--network', netName,
          '--cpus=1.0', '--cpuset-cpus=2',
          '--memory=4g', '--memory-swap=4g',
          '-p', `${hostPort}:8000`,
          '-e', `DATABASE_URL=${dbUrl}`,
          '-e', 'DB_MAX_CONNECTIONS=20',
          '-e', 'LOG_LEVEL=warning',
          '-e', 'PORT=8000',
          image,
        ]);
        const tAfterRun = performance.now();
        if (res.code !== 0) throw new Error(res.stderr);
        await waitForColdstart200(DIND_HOSTNAME, hostPort, path);
        const t200 = performance.now();
        rawTotalMs.push(Number((t200 - t0).toFixed(2)));
        rawAfterRunMs.push(Number((t200 - tAfterRun).toFixed(2)));

        for (let w = 0; w < 3; w++) {
          const wt0 = performance.now();
          const st = await rawHttpGetStatus(DIND_HOSTNAME, hostPort, path, 'proxy', 2000);
          if (st !== 200) throw new Error(`Warm check failed: ${st}`);
          warmMs.push(performance.now() - wt0);
        }
      } finally {
        await runCmd(['docker', 'rm', '-f', cont]);
      }
    }
    return {
      label,
      image,
      imageSizeMB: img.mb,
      imageSizeMiB: img.mib,
      imageSizeBytes: img.bytes,
      trials,
      totalMs: summarizeMs(rawTotalMs),
      afterDockerRunMs: summarizeMs(rawAfterRunMs),
      warmUpMs: summarizeMs(warmMs),
    };
  } finally {
    await cleanupSpikeResources();
  }
}

async function runPhaseCProfile(
  id: string,
  image: string,
  profile: 'ceiling' | 'steady' | 'ramp',
) {
  const suffix = `${id}-${profile}-${Date.now().toString(36)}`;
  const netName = `${SPIKE_PREFIX}-${suffix}-net`;
  const dbCont = `${SPIKE_PREFIX}-${suffix}-db`;
  const appCont = `${SPIKE_PREFIX}-${suffix}-app`;
  const proxyCont = `${SPIKE_PREFIX}-${suffix}-proxy`;
  const k6Cont = `${SPIKE_PREFIX}-${suffix}-k6`;
  const runOutDir = join(OUT_DIR, 'runs', `${id}-${profile}`);
  await Deno.mkdir(runOutDir, { recursive: true });

  const dbUrl = 'postgresql://postgres:chirper@db:5432/chirper';
  const img = await getImageMetrics(image);

  let stopStats = false;
  let k6Running = false;
  let statsPromise: Promise<void> | null = null;

  try {
    await runCmd(['docker', 'network', 'create', netName]);

    const dbRun = await runCmd([
      'docker', 'run', '-d',
      '--name', dbCont,
      '--network', netName,
      '--network-alias', 'db',
      '--cpus=4.0', '--cpuset-cpus=4,5,12,13',
      '--memory=4g', '--memory-swap=4g',
      '-e', 'POSTGRES_PASSWORD=chirper',
      '-e', 'POSTGRES_DB=chirper',
      PG_IMAGE,
    ]);
    if (dbRun.code !== 0) throw new Error(dbRun.stderr);
    await waitForDb(dbCont, 'postgres', 'chirper', 'chirper');

    const migrateArgs = image.includes('compiled')
      ? ['migrate']
      : ['deno', 'run', '-A', '--no-check', '--unstable-no-legacy-abort', 'src/main.ts', 'migrate'];
    const mig = await runCmd([
      'docker', 'run', '--rm',
      '--network', netName,
      '--name', `${SPIKE_PREFIX}-${suffix}-mig`,
      '--cpus=2.0', '--cpuset-cpus=4,5',
      '-e', `DATABASE_URL=${dbUrl}`,
      image, ...migrateArgs,
    ], { inherit: true });
    if (mig.code !== 0) throw new Error(`Migrate failed: ${mig.code}`);

    const appRun = await runCmd([
      'docker', 'run', '-d',
      '--name', appCont,
      '--network', netName,
      '--network-alias', 'app',
      '--cpus=1.0', '--cpuset-cpus=2',
      '--memory=4g', '--memory-swap=4g',
      '-e', `DATABASE_URL=${dbUrl}`,
      '-e', 'DB_MAX_CONNECTIONS=20',
      '-e', 'LOG_LEVEL=warning',
      '-e', 'PORT=8000',
      '-e', 'APP_URL=http://proxy',
      image,
    ]);
    if (appRun.code !== 0) throw new Error(appRun.stderr);

    const proxyRun = await runCmd([
      'docker', 'run', '-d',
      '--name', proxyCont,
      '--network', netName,
      '--network-alias', 'proxy',
      '--cpus=2.0', '--cpuset-cpus=3,11',
      '--memory=1g', '--memory-swap=1g',
      '-e', 'UPSTREAM_HOST=app',
      '-e', 'UPSTREAM_PORT=8000',
      '-e', 'PROXY_FORWARDED_PROTO=http',
      PROXY_IMAGE,
    ]);
    if (proxyRun.code !== 0) throw new Error(proxyRun.stderr);

    // Wait for /up == 200 via proxy
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const r = await runCmd([
        'docker', 'run', '--rm',
        '--network', netName,
        '--name', `${SPIKE_PREFIX}-${suffix}-wait`,
        '--entrypoint', 'sh',
        K6_IMAGE,
        '-c', "curl -sS -o /dev/null -w '%{http_code}' http://proxy/up",
      ]);
      if (r.code === 0 && r.stdout.trim() === '200') break;
      await new Promise((res) => setTimeout(res, 400));
    }

    // Idle baseline RAM
    const idleStats = await sampleContainers([
      { name: appCont, role: 'app' },
      { name: proxyCont, role: 'proxy' },
      { name: dbCont, role: 'db' },
    ]);
    const idleAppMemMiB = idleStats.find((s) => s.role === 'app')?.memMiB ?? null;

    const statsFile = join(runOutDir, 'stats.jsonl');
    await Deno.writeTextFile(statsFile, '');
    statsPromise = (async () => {
      while (!stopStats) {
        const targets = [
          { name: appCont, role: 'app' },
          { name: proxyCont, role: 'proxy' },
          { name: dbCont, role: 'db' },
        ];
        if (k6Running) targets.push({ name: k6Cont, role: 'k6' });
        const rows = await sampleContainers(targets);
        if (rows.length > 0) {
          await Deno.writeTextFile(
            statsFile,
            rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
            { append: true },
          );
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();

    const k6Create = await runCmd([
      'docker', 'create',
      '--name', k6Cont,
      '--network', netName,
      '--cpus=2.0', '--cpuset-cpus=6,7',
      '--memory=8g', '--memory-swap=8g',
      K6_IMAGE,
      'http://proxy',
      profile,
    ]);
    if (k6Create.code !== 0) throw new Error(k6Create.stderr);

    k6Running = true;
    const k6Start = await runCmd(['docker', 'start', '-a', k6Cont], { inherit: true });
    k6Running = false;
    stopStats = true;
    if (statsPromise) await statsPromise;

    const cpRes = await runCmd(['docker', 'cp', `${k6Cont}:/results/.`, runOutDir]);
    if (cpRes.code !== 0) throw new Error(`docker cp results failed: ${cpRes.stderr}`);

    await Deno.writeTextFile(
      join(runOutDir, 'meta.json'),
      JSON.stringify({
        app: id,
        label: image,
        db: 'postgres',
        profile,
        runNumber: 1,
        image,
        imageSizeBytes: img.bytes,
        imageSizeMB: img.mb,
        imageSizeMiB: img.mib,
        idleAppMemMiB,
        k6ExitCode: k6Start.code,
        completedAt: new Date().toISOString(),
      }, null, 2) + '\n',
    );

    const analysis = await analyzeRunDir(runOutDir);
    return analysis;
  } finally {
    stopStats = true;
    await cleanupSpikeResources();
  }
}

async function main(): Promise<void> {
  await Deno.mkdir(OUT_DIR, { recursive: true });
  const mode = Deno.args[0] ?? 'all';
  if (mode === 'coldstart') {
    const trials = Number(Deno.args[1] ?? '15');
    const sourceCs = await benchColdStartForImage(
      'Prisma 8 (Deno source)',
      'spike-prisma8-http-pg:latest',
      trials,
      19181,
    );
    const compiledCs = await benchColdStartForImage(
      'Prisma 8 (deno compile AOT)',
      'spike-prisma8-http-compiled-pg:latest',
      trials,
      19182,
    );
    const out = { recordedAt: new Date().toISOString(), source: sourceCs, compiled: compiledCs };
    await Deno.writeTextFile(join(OUT_DIR, 'coldstart.json'), JSON.stringify(out, null, 2) + '\n');
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (mode === 'ceiling') {
    const srcCeil = await runPhaseCProfile('prisma8-http-pg', 'spike-prisma8-http-pg:latest', 'ceiling');
    const cmpCeil = await runPhaseCProfile('prisma8-http-compiled-pg', 'spike-prisma8-http-compiled-pg:latest', 'ceiling');
    const out = { recordedAt: new Date().toISOString(), sourceCeiling: srcCeil, compiledCeiling: cmpCeil };
    await Deno.writeTextFile(join(OUT_DIR, 'phasec-ceiling.json'), JSON.stringify(out, null, 2) + '\n');
    console.log(JSON.stringify({
      sourceCeiling: {
        win: srcCeil.winningWindow,
        appRes: srcCeil.resources.app,
        idle: srcCeil.idleAppMemMiB,
        imgMB: srcCeil.imageSizeMB,
      },
      compiledCeiling: {
        win: cmpCeil.winningWindow,
        appRes: cmpCeil.resources.app,
        idle: cmpCeil.idleAppMemMiB,
        imgMB: cmpCeil.imageSizeMB,
      },
    }, null, 2));
    return;
  }

  if (mode === 'steady') {
    const srcSteady = await runPhaseCProfile('prisma8-http-pg', 'spike-prisma8-http-pg:latest', 'steady');
    await Deno.writeTextFile(join(OUT_DIR, 'phasec-steady.json'), JSON.stringify(srcSteady, null, 2) + '\n');
    console.log(JSON.stringify({
      win: srcSteady.winningWindow,
      totals: srcSteady.totals,
      appRes: srcSteady.resources.app,
      idle: srcSteady.idleAppMemMiB,
    }, null, 2));
    return;
  }

  if (mode === 'ramp') {
    const srcRamp = await runPhaseCProfile('prisma8-http-pg', 'spike-prisma8-http-pg:latest', 'ramp');
    await Deno.writeTextFile(join(OUT_DIR, 'phasec-ramp.json'), JSON.stringify(srcRamp, null, 2) + '\n');
    console.log(JSON.stringify({
      win: srcRamp.winningWindow,
      totals: srcRamp.totals,
      appRes: srcRamp.resources.app,
      idle: srcRamp.idleAppMemMiB,
    }, null, 2));
    return;
  }
}

await main();
