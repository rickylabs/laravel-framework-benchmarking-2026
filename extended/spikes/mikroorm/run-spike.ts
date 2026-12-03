/**
 * Spike Lane 2 — MikroORM v7.2.13 Benchmark & DX Evaluation Runner.
 *
 * Strictly isolated on `DOCKER_HOST=tcp://framework-bench-dind:2375` with
 * `spike-mikroorm-*` container/network/volume prefixes and unconditional cleanup.
 *
 * Phases:
 *   --phase dx         10-iter `deno check` edit loop, `isolatedDeclarations` test, `deno compile` & image sizes
 *   --phase s9         Track S9 matrix (PG 18 & MySQL 8.4 x Mode A UoW & Mode B Lean QB)
 *   --phase coldstart  30-trial 1-vCPU cold-start latency for PG 18 & MySQL 8.4
 *   --phase phase-c    1-vCPU HTTP+DB k6 throughput + proxy + idle/peak RAM (PG 18 & MySQL 8.4)
 *   --phase all        Run dx + s9 + coldstart + phase-c and write summary.json
 */

import { parseArgs } from 'jsr:@std/cli@^1.0.14/parse-args';
import { exists } from 'jsr:@std/fs@^1.0.14/exists';
import { join, resolve } from 'jsr:@std/path@^1.0.8';
import { analyzeRunDir, percentile, type RunAnalysis } from '../../../harness/analyze.ts';
import { REPO_ROOT } from '../../../harness/apps.ts';
import {
  buildK6Image,
  getDockerHost,
  getImageSize,
  imageExists,
  parseCpuPct,
  parseSizeToMiB,
  removeContainers,
  removeNetwork,
  removeVolume,
  runCmd,
  verifySeedData,
  waitForDb,
} from '../../../harness/docker.ts';
import { runS9, type S9Result } from '../../subsystems/wave1/harness/s9-driver.ts';

const SPIKE_DIR = resolve(REPO_ROOT, 'extended', 'spikes', 'mikroorm');
const RESULTS_DIR = resolve(REPO_ROOT, 'results', 'spikes', 'mikroorm');

const DOCKER_HOST_URL = getDockerHost();
Deno.env.set('DOCKER_HOST', DOCKER_HOST_URL);

const activeContainers = new Set<string>();
const activeNetworks = new Set<string>();
const activeVolumes = new Set<string>();

async function cleanupTrackedResources(): Promise<void> {
  const conts = Array.from(activeContainers);
  const nets = Array.from(activeNetworks);
  const vols = Array.from(activeVolumes);
  if (conts.length > 0) await removeContainers(conts).catch(() => {});
  if (nets.length > 0) {
    for (const n of nets) await removeNetwork(n).catch(() => {});
  }
  if (vols.length > 0) {
    for (const v of vols) await removeVolume(v).catch(() => {});
  }
  activeContainers.clear();
  activeNetworks.clear();
  activeVolumes.clear();
}

function getDinDHostname(): string {
  const u = new URL(DOCKER_HOST_URL.replace(/^tcp:\/\//, 'http://'));
  return u.hostname;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function summarizeNums(vals: number[]) {
  const s = [...vals].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
  return {
    p01: Number((percentile(s, 1) ?? 0).toFixed(1)),
    p05: Number((percentile(s, 5) ?? 0).toFixed(1)),
    p50: Number((percentile(s, 50) ?? 0).toFixed(1)),
    p95: Number((percentile(s, 95) ?? 0).toFixed(1)),
    p99: Number((percentile(s, 99) ?? 0).toFixed(1)),
    min: Number((s[0] ?? 0).toFixed(1)),
    max: Number((s[s.length - 1] ?? 0).toFixed(1)),
    mean: Number(mean.toFixed(1)),
  };
}

async function getPublishedPort(container: string, containerPort: number): Promise<number> {
  const res = await runCmd(['docker', 'port', container, `${containerPort}/tcp`]);
  if (res.code !== 0) {
    throw new Error(`docker port failed for ${container}:${containerPort}: ${res.stderr}`);
  }
  const line = res.stdout.trim().split(/\r?\n/)[0] ?? '';
  const idx = line.lastIndexOf(':');
  const port = Number(line.slice(idx + 1).trim());
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid published port '${line}' for ${container}`);
  }
  return port;
}

async function rawHttpGetStatus(
  hostname: string,
  port: number,
  pathWithQuery: string,
  hostHeader = 'localhost',
  timeoutMs = 2000,
): Promise<number> {
  let conn: Deno.TcpConn | null = null;
  const timer = setTimeout(() => {
    try {
      conn?.close();
    } catch {
      // ignore
    }
  }, timeoutMs);
  try {
    conn = await Deno.connect({ hostname, port });
    const req = new TextEncoder().encode(
      `GET ${pathWithQuery} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
    );
    let sent = 0;
    while (sent < req.length) {
      sent += await conn.write(req.subarray(sent));
    }
    const buf = new Uint8Array(1024);
    const dec = new TextDecoder();
    let acc = '';
    while (true) {
      const n = await conn.read(buf);
      if (n === null) break;
      acc += dec.decode(buf.subarray(0, n));
      const nl = acc.indexOf('\r\n');
      if (nl !== -1) {
        const match = acc.slice(0, nl).match(/^HTTP\/\d\.\d\s+(\d{3})\b/);
        return match ? Number.parseInt(match[1], 10) : 0;
      }
      if (acc.length > 4096) break;
    }
    return 0;
  } finally {
    clearTimeout(timer);
    try {
      conn?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForHttp200(
  hostname: string,
  port: number,
  pathWithQuery: string,
  hostHeader = 'localhost',
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await rawHttpGetStatus(hostname, port, pathWithQuery, hostHeader, 2000);
      if (st === 200) return;
    } catch {
      // retry
    }
    await sleep(10);
  }
  throw new Error(`Timed out waiting for HTTP 200 on ${hostname}:${port}${pathWithQuery}`);
}

interface StatSample {
  ts: string;
  tsMs: number;
  container: string;
  role: 'app' | 'proxy' | 'db' | 'k6';
  logical: string;
  cpuPct: number;
  memMiB: number;
  pids: number;
}

function startStatsSampler(
  containers: Array<{ name: string; role: 'app' | 'proxy' | 'db' | 'k6'; logical: string }>,
  outJsonlPath: string,
  includeK6Ref: { active: boolean },
): { stop: () => Promise<StatSample[]> } {
  const samples: StatSample[] = [];
  let stopped = false;
  const map = new Map(containers.map((c) => [c.name, c]));

  const loop = (async () => {
    while (!stopped) {
      const names = containers
        .filter((c) => c.role !== 'k6' || includeK6Ref.active)
        .map((c) => c.name);
      if (names.length > 0) {
        const res = await runCmd([
          'docker',
          'stats',
          '--no-stream',
          '--format',
          '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.PIDs}}',
          ...names,
        ]).catch(() => ({ code: 1, stdout: '', stderr: '' }));
        if (res.code === 0 && res.stdout.trim().length > 0) {
          const now = new Date();
          const ts = now.toISOString();
          const tsMs = now.getTime();
          const lines: string[] = [];
          for (const line of res.stdout.trim().split(/\r?\n/)) {
            const parts = line.split('|');
            if (parts.length < 4) continue;
            const [name, cpuRaw, memRaw, pidsRaw] = parts;
            const meta = map.get(name.trim());
            if (!meta) continue;
            const usedPart = (memRaw.split('/')[0] ?? '').trim();
            const sample: StatSample = {
              ts,
              tsMs,
              container: meta.name,
              role: meta.role,
              logical: meta.logical,
              cpuPct: parseCpuPct(cpuRaw),
              memMiB: Number(parseSizeToMiB(usedPart).toFixed(2)),
              pids: Number(pidsRaw.trim()) || 0,
            };
            samples.push(sample);
            lines.push(JSON.stringify(sample));
          }
          if (lines.length > 0) {
            await Deno.writeTextFile(outJsonlPath, lines.join('\n') + '\n', { append: true });
          }
        }
      }
      if (!stopped) await sleep(1000);
    }
  })();

  return {
    stop: async () => {
      stopped = true;
      await loop;
      return samples;
    },
  };
}

function summarizeS9Stats(samples: StatSample[]) {
  const perTs = new Map<string, { appCpu: number; appMem: number; sidecarMem: number }>();
  for (const s of samples) {
    const e = perTs.get(s.ts) ?? { appCpu: 0, appMem: 0, sidecarMem: 0 };
    if (s.role === 'app') {
      e.appCpu += s.cpuPct;
      e.appMem += s.memMiB;
    } else {
      e.sidecarMem += s.memMiB;
    }
    perTs.set(s.ts, e);
  }
  let appPeakCpuPct = 0;
  let appPeakMemMiB = 0;
  let sidecarsPeakMemMiB = 0;
  let wholeDeploymentPeakMemMiB = 0;
  for (const v of perTs.values()) {
    appPeakCpuPct = Math.max(appPeakCpuPct, v.appCpu);
    appPeakMemMiB = Math.max(appPeakMemMiB, v.appMem);
    sidecarsPeakMemMiB = Math.max(sidecarsPeakMemMiB, v.sidecarMem);
    wholeDeploymentPeakMemMiB = Math.max(wholeDeploymentPeakMemMiB, v.appMem + v.sidecarMem);
  }
  return {
    appPeakCpuPct: Number(appPeakCpuPct.toFixed(2)),
    appPeakMemMiB: Number(appPeakMemMiB.toFixed(2)),
    sidecarsPeakMemMiB: Number(sidecarsPeakMemMiB.toFixed(2)),
    wholeDeploymentPeakMemMiB: Number(wholeDeploymentPeakMemMiB.toFixed(2)),
  };
}

async function sampleIdleMemMiB(containerName: string): Promise<number | null> {
  const res = await runCmd([
    'docker',
    'stats',
    '--no-stream',
    '--format',
    '{{.MemUsage}}',
    containerName,
  ]);
  if (res.code !== 0 || !res.stdout.trim()) return null;
  const used = (res.stdout.trim().split('/')[0] ?? '').trim();
  return Number(parseSizeToMiB(used).toFixed(2));
}

// -----------------------------------------------------------------------------
// Phase 1: Deno 2.9.8 + isolatedDeclarations + deno compile + deno check loop
// -----------------------------------------------------------------------------
async function runDxPhase() {
  console.log('[dx] Running Deno 2.9.8 DX, isolatedDeclarations, compile, and 10x edit loop...');
  const contName = `spike-mikroorm-dx-${Date.now().toString(36)}`;
  const tmpCopy = await Deno.makeTempDir({ prefix: 'spike-mikroorm-dx-src-' });

  try {
    // 1. Test isolatedDeclarations behavior: annotated EntitySchema<T> vs unannotated defineEntity
    await Deno.copyFile(join(SPIKE_DIR, 'deno.json'), join(tmpCopy, 'deno.json'));
    await Deno.mkdir(join(tmpCopy, 'src'), { recursive: true });
    await Deno.mkdir(join(tmpCopy, 'scripts'), { recursive: true });
    for await (const entry of Deno.readDir(join(SPIKE_DIR, 'src'))) {
      if (entry.isFile && entry.name.endsWith('.ts')) {
        await Deno.copyFile(join(SPIKE_DIR, 'src', entry.name), join(tmpCopy, 'src', entry.name));
      }
    }
    await Deno.copyFile(
      join(SPIKE_DIR, 'scripts', 'build-compiled.ts'),
      join(tmpCopy, 'scripts', 'build-compiled.ts'),
    );

    const probeDir = await Deno.makeTempDir({ prefix: 'spike-mikroorm-id-probe-' });
    await Deno.copyFile(join(SPIKE_DIR, 'deno.json'), join(probeDir, 'deno.json'));
    const unannotatedPath = join(probeDir, 'unannotated-probe.ts');
    await Deno.writeTextFile(
      unannotatedPath,
      `import { defineEntity, p } from '@mikro-orm/core';\nexport const Probe = defineEntity({ name: 'Probe', properties: { id: p.integer().primary() } });\n`,
    );
    const unannotatedCheck = await runCmd(['deno', 'check', unannotatedPath], { cwd: probeDir });
    await Deno.remove(probeDir, { recursive: true }).catch(() => {});
    const annotatedCheck = await runCmd(['deno', 'task', 'check'], { cwd: SPIKE_DIR });
    if (annotatedCheck.code !== 0) {
      throw new Error(`Annotated isolatedDeclarations check failed: ${annotatedCheck.stderr}`);
    }

    // 2. Measure 10-iter edit -> deno check inside 4-vCPU DinD container (matching harness/bench-builds.ts)
    activeContainers.add(contName);
    const startRes = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      contName,
      '--entrypoint',
      'sh',
      '--cpus=4.0',
      '--cpuset-cpus=4,5,12,13',
      '--memory=8g',
      '--memory-swap=8g',
      'denoland/deno:2.9.8',
      '-c',
      'sleep 3600',
    ]);
    if (startRes.code !== 0) {
      throw new Error(`Failed starting DX container: ${startRes.stderr}`);
    }

    await runCmd(['docker', 'exec', contName, 'mkdir', '-p', '/work']);
    const cpRes = await runCmd(['docker', 'cp', tmpCopy, `${contName}:/work/app`]);
    if (cpRes.code !== 0) {
      throw new Error(`docker cp into DX container failed: ${cpRes.stderr}`);
    }

    const runEditLoop = async (checkCmd: string, editTarget: string, trials = 10) => {
      const script = `
        set -eu
        cd /work/app
        rm -f unannotated-probe.ts
        deno cache --no-lock src/entry-pg.ts src/entry-mysql.ts >/dev/null 2>&1
        ${checkCmd} >/dev/null 2>&1
        cp "${editTarget}" "${editTarget}.orig"
        for i in $(seq 1 ${trials}); do
          cp "${editTarget}.orig" "${editTarget}"
          printf '\n// bench-edit-iter-%s\n' "$i" >> "${editTarget}"
          t0=$(date +%s%N)
          ${checkCmd} >/dev/null 2>&1
          t1=$(date +%s%N)
          printf '%s\n' "$((t1 - t0))"
        done
        cp "${editTarget}.orig" "${editTarget}"
      `;
      const res = await runCmd(['docker', 'exec', contName, 'sh', '-c', script]);
      if (res.code !== 0) {
        throw new Error(`Edit loop '${checkCmd}' failed: ${res.stderr}\n${res.stdout}`);
      }
      const iterMs = res.stdout
        .trim()
        .split('\n')
        .map((s) => Number((Number(s.trim()) / 1_000_000).toFixed(1)))
        .filter((n) => Number.isFinite(n));
      return {
        command: checkCmd,
        trials: iterMs.length,
        iterMs,
        ...summarizeNums(iterMs),
      };
    };

    const pgLoop = await runEditLoop(
      'deno check --no-lock --unstable-kv src/entry-pg.ts',
      '/work/app/src/server.ts',
      10,
    );
    const mysqlLoop = await runEditLoop(
      'deno check --no-lock --unstable-kv src/entry-mysql.ts',
      '/work/app/src/server.ts',
      10,
    );
    const fullLoop = await runEditLoop(
      'deno check --no-lock --unstable-kv src/types.ts src/entities.s9.ts src/entities.chirper.ts src/contract.chirper.ts src/orm-factory.ts src/s9-repository.ts src/chirper-repository.ts src/migrate.ts src/server.ts src/entry-pg.ts src/entry-mysql.ts',
      '/work/app/src/server.ts',
      10,
    );

    // 3. Measure bundle + deno compile inside the same warm 4-vCPU DinD container
    const compileScript = `
      set -eu
      cd /work/app
      deno run --no-lock -A scripts/build-compiled.ts --out-dir /tmp/out --engine all
    `;
    const compRes = await runCmd(['docker', 'exec', contName, 'sh', '-c', compileScript]);
    if (compRes.code !== 0) {
      throw new Error(`Compile inside DX container failed: ${compRes.stderr}\n${compRes.stdout}`);
    }
    const buildStats = compRes.stdout
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l));

    // 4. Image sizes
    const imageSizes = {
      'spike-mikroorm-s9': await getImageSize('spike-mikroorm-s9:latest'),
      'spike-mikroorm-pg': await getImageSize('spike-mikroorm-pg:latest'),
      'spike-mikroorm-mysql': await getImageSize('spike-mikroorm-mysql:latest'),
    };

    const result = {
      recordedAt: new Date().toISOString(),
      denoVersion: (await runCmd(['deno', '--version'])).stdout.split('\n')[0]?.trim(),
      mikroOrmVersion: '7.2.13',
      isolatedDeclarations: {
        unannotatedDefineEntityPassed: unannotatedCheck.code === 0,
        unannotatedErrorSnippet: (unannotatedCheck.stderr || unannotatedCheck.stdout)
          .trim()
          .split('\n')
          .slice(0, 6)
          .join('\n'),
        annotatedEntitySchemaPassed: annotatedCheck.code === 0,
      },
      editCheckLoops: {
        entryPg: pgLoop,
        entryMysql: mysqlLoop,
        fullWorkspace: fullLoop,
        prisma7BaselineNetscriptP50Ms: 930.3,
        prisma7BaselineNetscriptP95Ms: 1006.9,
      },
      aotCompile: buildStats,
      imageSizes,
    };

    await Deno.mkdir(RESULTS_DIR, { recursive: true });
    await Deno.writeTextFile(join(RESULTS_DIR, 'dx.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(
      `[dx] entry-pg deno check p50=${pgLoop.p50}ms (vs Prisma 7 930.3ms), entry-mysql p50=${mysqlLoop.p50}ms, full p50=${fullLoop.p50}ms`,
    );
    return result;
  } finally {
    await Deno.remove(tmpCopy, { recursive: true }).catch(() => {});
    await cleanupTrackedResources();
  }
}

// -----------------------------------------------------------------------------
// Phase 2: Track S9 Matrix (PG 18 & MySQL 8.4 x Mode A UoW & Mode B Lean QB)
// -----------------------------------------------------------------------------
async function runS9Target(engine: 'postgres' | 'mysql', ormMode: 'uow' | 'lean') {
  const targetId = `mikroorm-s9-${engine === 'postgres' ? 'pg' : 'mysql'}-${ormMode}`;
  const outDir = join(RESULTS_DIR, 's9', targetId);
  await Deno.mkdir(outDir, { recursive: true });

  const stamp = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
  const prefix = `spike-mikroorm-s9-${engine}-${ormMode}-${stamp}`;
  const netName = `${prefix}-net`;
  const dbName = `${prefix}-db`;
  const appName = `${prefix}-app`;
  const dbImage = engine === 'mysql' ? 'mysql:8.4' : 'postgres:18';
  const appImage = 'spike-mikroorm-s9:latest';
  const dindHost = getDinDHostname();
  const dbPassword = engine === 'mysql' ? 'root' : 'postgres';
  const dbUrl = engine === 'mysql'
    ? 'mysql://root:root@db:3306/chirper'
    : 'postgres://postgres:postgres@db:5432/chirper';

  let sampler: { stop: () => Promise<StatSample[]> } | undefined;

  try {
    activeNetworks.add(netName);
    const nRes = await runCmd(['docker', 'network', 'create', netName]);
    if (nRes.code !== 0) throw new Error(`network create failed: ${nRes.stderr}`);

    activeContainers.add(dbName);
    const dbArgs = [
      'docker',
      'run',
      '-d',
      '--name',
      dbName,
      '--network',
      netName,
      '--network-alias',
      'db',
      '--cpus=4.0',
      '--cpuset-cpus=4,5,12,13',
      '--memory=4g',
      '--memory-swap=4g',
      '--ulimit',
      'nofile=65536:65536',
      ...(engine === 'mysql'
        ? ['-e', 'MYSQL_ROOT_PASSWORD=root', '-e', 'MYSQL_DATABASE=chirper']
        : ['-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=chirper']),
      dbImage,
      ...(engine === 'postgres' ? ['-c', 'max_connections=250'] : []),
    ];
    const dbRun = await runCmd(dbArgs);
    if (dbRun.code !== 0) throw new Error(`db run failed: ${dbRun.stderr}`);
    await waitForDb(dbName, engine, dbPassword, 'chirper');

    const commonEnv = [
      '-e',
      'PORT=8000',
      '-e',
      'LOG_LEVEL=warning',
      '-e',
      `DB_ENGINE=${engine}`,
      '-e',
      `ORM_MODE=${ormMode}`,
      '-e',
      'SPIKE_MODE=s9',
      '-e',
      `DATABASE_URL=${dbUrl}`,
      '-e',
      'DB_MAX_CONNECTIONS=20',
    ];

    // Run migrate twice to verify SchemaGenerator + seed idempotency
    const mig1 = await runCmd([
      'docker',
      'run',
      '--rm',
      '--network',
      netName,
      '--cpus=1.0',
      '--cpuset-cpus=2',
      '--memory=4g',
      '--memory-swap=4g',
      ...commonEnv,
      appImage,
      'migrate',
    ]);
    if (mig1.code !== 0) {
      throw new Error(`migrate #1 failed for ${targetId}: ${mig1.stderr}\n${mig1.stdout}`);
    }
    const mig2 = await runCmd([
      'docker',
      'run',
      '--rm',
      '--network',
      netName,
      '--cpus=1.0',
      '--cpuset-cpus=2',
      '--memory=4g',
      '--memory-swap=4g',
      ...commonEnv,
      appImage,
      'migrate',
    ]);
    if (mig2.code !== 0) {
      throw new Error(`migrate #2 (idempotency) failed for ${targetId}: ${mig2.stderr}\n${mig2.stdout}`);
    }

    const parseMigJson = (raw: string) => {
      const line = raw.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
      return line ? JSON.parse(line) : null;
    };
    const mig1Meta = parseMigJson(mig1.stdout);
    const mig2Meta = parseMigJson(mig2.stdout);

    // Boot App
    activeContainers.add(appName);
    const appRun = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      appName,
      '--network',
      netName,
      '--network-alias',
      'app',
      '--cpus=1.0',
      '--cpuset-cpus=2',
      '--memory=4g',
      '--memory-swap=4g',
      '--ulimit',
      'nofile=65536:65536',
      '-p',
      '0:8000',
      ...commonEnv,
      appImage,
      'serve',
    ]);
    if (appRun.code !== 0) throw new Error(`app run failed: ${appRun.stderr}`);

    const appPort = await getPublishedPort(appName, 8000);
    const baseUrl = `http://${dindHost}:${appPort}`;
    await waitForHttp200(dindHost, appPort, '/up');

    const idleAppMemMiB = await sampleIdleMemMiB(appName);
    const appImgSize = await getImageSize(appImage);
    const dbImgSize = await getImageSize(dbImage);

    const statsPath = join(outDir, 'stats.jsonl');
    await Deno.writeTextFile(statsPath, '');
    sampler = startStatsSampler(
      [
        { name: appName, role: 'app', logical: 'app' },
        { name: dbName, role: 'db', logical: 'sidecar-db' },
      ],
      statsPath,
      { active: false },
    );

    const s9Result: S9Result = await runS9({
      baseUrl,
      concurrency: 16,
      bulkConcurrency: 4,
      durationMs: 5000,
    });

    const samples = await sampler.stop();
    sampler = undefined;
    const statsSummary = summarizeS9Stats(samples);

    const output = {
      target: targetId,
      track: 's9',
      stack: 'netscript-mikroorm',
      engine,
      ormMode,
      idleAppMemMiB,
      migrationIdempotency: {
        firstRun: mig1Meta,
        secondRun: mig2Meta,
      },
      footprint: {
        appImageMB: appImgSize.mb,
        sidecarsImageMB: dbImgSize.mb,
        wholeDeploymentImageMB: Number((appImgSize.mb + dbImgSize.mb).toFixed(2)),
        ...statsSummary,
      },
      result: s9Result,
    };

    await Deno.writeTextFile(join(outDir, 'result.json'), JSON.stringify(output, null, 2) + '\n');
    console.log(
      `[s9] ${targetId}: ` +
        s9Result.ops.map((o) => `${o.op}=${o.rps} RPS (p99=${o.p99Ms}ms)`).join(', ') +
        ` | appPeakRAM=${statsSummary.appPeakMemMiB}MiB`,
    );
    return output;
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await cleanupTrackedResources();
  }
}

// -----------------------------------------------------------------------------
// Phase 3: Coldstart (30 trials) + Phase C 1-vCPU HTTP+DB Throughput
// -----------------------------------------------------------------------------
async function runColdstartTarget(engine: 'postgres' | 'mysql', trials = 30) {
  const appId = `mikroorm-${engine === 'postgres' ? 'pg' : 'mysql'}`;
  const appImage = engine === 'postgres' ? 'spike-mikroorm-pg:latest' : 'spike-mikroorm-mysql:latest';
  const dbImage = engine === 'mysql' ? 'mysql:8.4' : 'postgres:18';
  const dbPassword = 'chirper';
  const dbName = 'chirper';
  const dbUrl = engine === 'mysql'
    ? 'mysql://root:chirper@db:3306/chirper'
    : 'postgres://postgres:chirper@db:5432/chirper';
  const dindHost = getDinDHostname();
  const imgSize = await getImageSize(appImage);

  const stamp = Date.now().toString(36);
  const netName = `spike-mikroorm-cs-net-${engine}-${stamp}`;
  const dbVol = `spike-mikroorm-cs-vol-${engine}-${stamp}`;
  const dbCont = `spike-mikroorm-cs-db-${engine}-${stamp}`;

  const rawTotalMs: number[] = [];
  const rawDockerRunMs: number[] = [];
  const rawAfterDockerRunMs: number[] = [];
  const warmSamples: number[] = [];

  try {
    activeNetworks.add(netName);
    activeVolumes.add(dbVol);
    await runCmd(['docker', 'network', 'create', netName]);
    await runCmd(['docker', 'volume', 'create', dbVol]);

    activeContainers.add(dbCont);
    const dbMount = engine === 'mysql' ? '/var/lib/mysql' : '/var/lib/postgresql';
    const dbRun = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      dbCont,
      '--network',
      netName,
      '--network-alias',
      'db',
      '--cpus=4.0',
      '--cpuset-cpus=4,5,12,13',
      '--memory=4g',
      '--memory-swap=4g',
      '-v',
      `${dbVol}:${dbMount}`,
      ...(engine === 'mysql'
        ? ['-e', `MYSQL_ROOT_PASSWORD=${dbPassword}`, '-e', `MYSQL_DATABASE=${dbName}`]
        : ['-e', `POSTGRES_PASSWORD=${dbPassword}`, '-e', `POSTGRES_DB=${dbName}`]),
      dbImage,
    ]);
    if (dbRun.code !== 0) throw new Error(`coldstart DB boot failed: ${dbRun.stderr}`);
    await waitForDb(dbCont, engine, dbPassword, dbName);

    const commonEnv = [
      '-e',
      'PORT=8000',
      '-e',
      'LOG_LEVEL=warning',
      '-e',
      `DB_ENGINE=${engine}`,
      '-e',
      'ORM_MODE=uow',
      '-e',
      'SPIKE_MODE=chirper',
      '-e',
      `DATABASE_URL=${dbUrl}`,
      '-e',
      'DB_MAX_CONNECTIONS=20',
    ];

    const mig = await runCmd([
      'docker',
      'run',
      '--rm',
      '--network',
      netName,
      '--cpus=2.0',
      '--cpuset-cpus=4,5',
      ...commonEnv,
      appImage,
      'migrate',
    ]);
    if (mig.code !== 0) throw new Error(`coldstart migrate failed: ${mig.stderr}\n${mig.stdout}`);
    await verifySeedData(dbCont, engine, dbPassword, dbName, 'authors', 'chirps');

    const hostPort = engine === 'postgres' ? 18188 : 18189;
    for (let i = 1; i <= trials; i++) {
      const contName = `spike-mikroorm-cs-${engine}-${i}-${stamp}`;
      const reqPath = `/up?trial=${i}`;
      activeContainers.add(contName);
      const t0 = performance.now();
      try {
        const res = await runCmd([
          'docker',
          'run',
          '-d',
          '--name',
          contName,
          '--network',
          netName,
          '--cpus=1.0',
          '--cpuset-cpus=2',
          '--memory=4g',
          '--memory-swap=4g',
          '-p',
          `${hostPort}:8000`,
          ...commonEnv,
          appImage,
        ]);
        const tAfterRun = performance.now();
        if (res.code !== 0) throw new Error(`coldstart docker run failed: ${res.stderr}`);
        await waitForHttp200(dindHost, hostPort, reqPath, 'proxy');
        const t200 = performance.now();
        rawTotalMs.push(Number((t200 - t0).toFixed(2)));
        rawDockerRunMs.push(Number((tAfterRun - t0).toFixed(2)));
        rawAfterDockerRunMs.push(Number((t200 - tAfterRun).toFixed(2)));

        for (let w = 0; w < 3; w++) {
          const wt0 = performance.now();
          const st = await rawHttpGetStatus(dindHost, hostPort, reqPath, 'proxy');
          if (st !== 200) throw new Error(`Warm /up probe failed (${st})`);
          warmSamples.push(performance.now() - wt0);
        }
      } finally {
        await removeContainers([contName]);
        activeContainers.delete(contName);
      }
      if (i % 10 === 0 || i === trials) {
        console.log(`[coldstart] ${appId}: ${i}/${trials} (latest=${rawTotalMs.at(-1)}ms)`);
      }
    }

    const result = {
      app: appId,
      db: engine,
      image: appImage,
      imageSizeBytes: imgSize.bytes,
      imageSizeMB: imgSize.mb,
      imageSizeMiB: imgSize.mib,
      trials,
      totalMs: summarizeNums(rawTotalMs),
      afterDockerRunMs: summarizeNums(rawAfterDockerRunMs),
      warmUpMs: summarizeNums(warmSamples),
      rawTotalMs,
      recordedAt: new Date().toISOString(),
    };
    const outDir = join(RESULTS_DIR, 'coldstart');
    await Deno.mkdir(outDir, { recursive: true });
    await Deno.writeTextFile(join(outDir, `${appId}.json`), JSON.stringify(result, null, 2) + '\n');
    console.log(
      `[coldstart] ${appId}: p50=${result.totalMs.p50}ms p95=${result.totalMs.p95}ms p99=${result.totalMs.p99}ms warm=${result.warmUpMs.p50}ms`,
    );
    return result;
  } finally {
    await cleanupTrackedResources();
  }
}

async function waitForProxyHealth(net: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const res = await runCmd([
      'docker',
      'run',
      '--rm',
      '--network',
      net,
      '--entrypoint',
      'sh',
      'chirper-k6:latest',
      '-c',
      "curl -sS -o /dev/null -w '%{http_code}' http://proxy/up",
    ]);
    if (res.code === 0 && res.stdout.trim() === '200') return;
    last = `${res.stdout} ${res.stderr}`.trim();
    await sleep(400);
  }
  throw new Error(`Timed out waiting for http://proxy/up (last: ${last})`);
}

async function preflightCheckProxy(net: string): Promise<void> {
  const probeScript = `
    set -eu
    hdr_file=$(mktemp)
    body_file=$(mktemp)
    trap 'rm -f "$hdr_file" "$body_file"' EXIT
    code=$(curl -sS -D "$hdr_file" -o "$body_file" -w '%{http_code}' \
      -H 'Accept: application/json' -H 'Accept-Encoding: gzip' \
      http://proxy/api/v1/chirps)
    printf 'STATUS:%s\n' "$code"
    cat "$hdr_file" | tr -d '\r'
    printf 'BODY_DECODED:'
    gzip -dc "$body_file" || cat "$body_file"
    printf '\n'
  `;
  const res = await runCmd([
    'docker',
    'run',
    '--rm',
    '--network',
    net,
    '--entrypoint',
    'sh',
    'chirper-k6:latest',
    '-c',
    probeScript,
  ]);
  if (res.code !== 0) throw new Error(`Preflight failed: ${res.stderr}`);
  const out = res.stdout;
  const status = Number(out.match(/^STATUS:(\d+)/m)?.[1] ?? 0);
  if (status !== 200) throw new Error(`Preflight /api/v1/chirps status=${status}`);
  if (!/^content-encoding:\s*gzip\b/im.test(out) || !/^vary:.*accept-encoding/im.test(out)) {
    throw new Error(`Preflight missing gzip/Vary:\n${out.slice(0, 600)}`);
  }
  const bodyIdx = out.indexOf('BODY_DECODED:');
  const parsed = JSON.parse(out.slice(bodyIdx + 'BODY_DECODED:'.length).trim()) as {
    results?: unknown[];
  };
  if (!Array.isArray(parsed.results) || parsed.results.length !== 50) {
    throw new Error(`Preflight expected 50 rows, got ${parsed.results?.length}`);
  }
}

async function runPhaseCTarget(
  engine: 'postgres' | 'mysql',
  ormMode: 'uow' | 'lean',
  profile: 'ceiling' | 'ramp' | 'steady' | 'smoke',
): Promise<RunAnalysis> {
  if (!(await imageExists('chirper-proxy:latest'))) {
    throw new Error('chirper-proxy:latest missing on DinD');
  }
  if (!(await imageExists('chirper-k6:latest'))) {
    await buildK6Image();
  }

  const appId = `mikroorm-${engine === 'postgres' ? 'pg' : 'mysql'}-${ormMode}`;
  const appImage = engine === 'postgres' ? 'spike-mikroorm-pg:latest' : 'spike-mikroorm-mysql:latest';
  const dbImage = engine === 'mysql' ? 'mysql:8.4' : 'postgres:18';
  const outDir = join(RESULTS_DIR, 'phase-c', appId, profile);
  await Deno.mkdir(outDir, { recursive: true });

  const stamp = Date.now().toString(36);
  const prefix = `spike-mikroorm-pc-${engine}-${ormMode}-${profile}-${stamp}`;
  const netName = `${prefix}-net`;
  const dbVol = `${prefix}-vol`;
  const dbCont = `${prefix}-db`;
  const appCont = `${prefix}-app`;
  const proxyCont = `${prefix}-proxy`;
  const k6Cont = `${prefix}-k6`;

  const dbPassword = 'chirper';
  const dbName = 'chirper';
  const dbUrl = engine === 'mysql'
    ? 'mysql://root:chirper@db:3306/chirper'
    : 'postgres://postgres:chirper@db:5432/chirper';

  let sampler: { stop: () => Promise<StatSample[]> } | undefined;
  const includeK6Ref = { active: false };

  try {
    activeNetworks.add(netName);
    activeVolumes.add(dbVol);
    await runCmd(['docker', 'network', 'create', netName]);
    await runCmd(['docker', 'volume', 'create', dbVol]);

    activeContainers.add(dbCont);
    const dbMount = engine === 'mysql' ? '/var/lib/mysql' : '/var/lib/postgresql';
    const dbRun = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      dbCont,
      '--network',
      netName,
      '--network-alias',
      'db',
      '--cpus=4.0',
      '--cpuset-cpus=4,5,12,13',
      '--memory=4g',
      '--memory-swap=4g',
      '-v',
      `${dbVol}:${dbMount}`,
      ...(engine === 'mysql'
        ? ['-e', `MYSQL_ROOT_PASSWORD=${dbPassword}`, '-e', `MYSQL_DATABASE=${dbName}`]
        : ['-e', `POSTGRES_PASSWORD=${dbPassword}`, '-e', `POSTGRES_DB=${dbName}`]),
      dbImage,
    ]);
    if (dbRun.code !== 0) throw new Error(`Phase C DB failed: ${dbRun.stderr}`);
    await waitForDb(dbCont, engine, dbPassword, dbName);

    const commonEnv = [
      '-e',
      'PORT=8000',
      '-e',
      'LOG_LEVEL=warning',
      '-e',
      `DB_ENGINE=${engine}`,
      '-e',
      `ORM_MODE=${ormMode}`,
      '-e',
      'SPIKE_MODE=chirper',
      '-e',
      `DATABASE_URL=${dbUrl}`,
      '-e',
      'DB_MAX_CONNECTIONS=20',
    ];

    const mig = await runCmd([
      'docker',
      'run',
      '--rm',
      '--network',
      netName,
      '--cpus=2.0',
      '--cpuset-cpus=4,5',
      ...commonEnv,
      appImage,
      'migrate',
    ]);
    if (mig.code !== 0) throw new Error(`Phase C migrate failed: ${mig.stderr}\n${mig.stdout}`);
    await verifySeedData(dbCont, engine, dbPassword, dbName, 'authors', 'chirps');

    activeContainers.add(appCont);
    const appRun = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      appCont,
      '--network',
      netName,
      '--network-alias',
      'app',
      '--cpus=1.0',
      '--cpuset-cpus=2',
      '--memory=4g',
      '--memory-swap=4g',
      ...commonEnv,
      appImage,
      'serve',
    ]);
    if (appRun.code !== 0) throw new Error(`Phase C app failed: ${appRun.stderr}`);

    activeContainers.add(proxyCont);
    const proxyRun = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      proxyCont,
      '--network',
      netName,
      '--network-alias',
      'proxy',
      '--cpus=2.0',
      '--cpuset-cpus=3,11',
      '--memory=1g',
      '--memory-swap=1g',
      '-e',
      'UPSTREAM_HOST=app',
      '-e',
      'UPSTREAM_PORT=8000',
      '-e',
      'PROXY_FORWARDED_PROTO=http',
      'chirper-proxy:latest',
    ]);
    if (proxyRun.code !== 0) throw new Error(`Phase C proxy failed: ${proxyRun.stderr}`);

    await waitForProxyHealth(netName);
    await preflightCheckProxy(netName);
    const idleAppMemMiB = await sampleIdleMemMiB(appCont);
    const imgSize = await getImageSize(appImage);

    const statsPath = join(outDir, 'stats.jsonl');
    await Deno.writeTextFile(statsPath, '');
    sampler = startStatsSampler(
      [
        { name: appCont, role: 'app', logical: 'app' },
        { name: proxyCont, role: 'proxy', logical: 'proxy' },
        { name: dbCont, role: 'db', logical: 'db' },
        { name: k6Cont, role: 'k6', logical: 'k6' },
      ],
      statsPath,
      includeK6Ref,
    );

    activeContainers.add(k6Cont);
    const k6Create = await runCmd([
      'docker',
      'create',
      '--name',
      k6Cont,
      '--network',
      netName,
      '--cpus=2.0',
      '--cpuset-cpus=6,7',
      '--memory=8g',
      '--memory-swap=8g',
      'chirper-k6:latest',
      'http://proxy',
      profile,
    ]);
    if (k6Create.code !== 0) throw new Error(`k6 create failed: ${k6Create.stderr}`);

    includeK6Ref.active = true;
    console.log(`[phase-c] Running k6 (${profile}) for ${appId}...`);
    const k6Start = await runCmd(['docker', 'start', '-a', k6Cont], { inherit: true });
    includeK6Ref.active = false;

    await sampler.stop();
    sampler = undefined;

    const cpRes = await runCmd(['docker', 'cp', `${k6Cont}:/results/.`, outDir]);
    if (cpRes.code !== 0) throw new Error(`docker cp k6 results failed: ${cpRes.stderr}`);

    const inspectApp = await runCmd(['docker', 'inspect', '--format', '{{json .State}}', appCont]);
    await Deno.writeTextFile(join(outDir, 'app-exit.json'), inspectApp.stdout.trim() + '\n');

    const meta = {
      app: appId,
      label: `NetScript MikroORM v7.2.13 (${engine}, ${ormMode})`,
      db: engine,
      profile,
      runNumber: 1,
      image: appImage,
      imageSizeBytes: imgSize.bytes,
      imageSizeMB: imgSize.mb,
      imageSizeMiB: imgSize.mib,
      idleAppMemMiB,
      k6ExitCode: k6Start.code,
      completedAt: new Date().toISOString(),
    };
    await Deno.writeTextFile(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

    const analysis = await analyzeRunDir(outDir);
    await Deno.writeTextFile(join(outDir, 'analysis.json'), JSON.stringify(analysis, null, 2) + '\n');
    console.log(
      `[phase-c] ${appId} (${profile}): winRPS=${analysis.winningWindow?.rps} p50=${analysis.winningWindow?.p50Ms}ms p99=${analysis.winningWindow?.p99Ms}ms idle=${idleAppMemMiB}MiB peak=${analysis.resources.app.peakMemMiB}MiB`,
    );
    return analysis;
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await cleanupTrackedResources();
  }
}

async function aggregateSummary() {
  const dxPath = join(RESULTS_DIR, 'dx.json');
  const dx = (await exists(dxPath)) ? JSON.parse(await Deno.readTextFile(dxPath)) : null;

  const s9Targets: Record<string, unknown> = {};
  for (const name of [
    'mikroorm-s9-pg-uow',
    'mikroorm-s9-pg-lean',
    'mikroorm-s9-mysql-uow',
    'mikroorm-s9-mysql-lean',
  ]) {
    const p = join(RESULTS_DIR, 's9', name, 'result.json');
    if (await exists(p)) s9Targets[name] = JSON.parse(await Deno.readTextFile(p));
  }

  const coldstarts: Record<string, unknown> = {};
  for (const name of ['mikroorm-pg', 'mikroorm-mysql']) {
    const p = join(RESULTS_DIR, 'coldstart', `${name}.json`);
    if (await exists(p)) coldstarts[name] = JSON.parse(await Deno.readTextFile(p));
  }

  const phaseC: Record<string, Record<string, unknown>> = {};
  const pcRoot = join(RESULTS_DIR, 'phase-c');
  if (await exists(pcRoot)) {
    for await (const appDir of Deno.readDir(pcRoot)) {
      if (!appDir.isDirectory) continue;
      phaseC[appDir.name] = {};
      for await (const profDir of Deno.readDir(join(pcRoot, appDir.name))) {
        if (!profDir.isDirectory) continue;
        const ap = join(pcRoot, appDir.name, profDir.name, 'analysis.json');
        if (await exists(ap)) {
          phaseC[appDir.name][profDir.name] = JSON.parse(await Deno.readTextFile(ap));
        }
      }
    }
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    spike: 'mikroorm-v7',
    packages: {
      '@mikro-orm/core': '7.2.13',
      '@mikro-orm/postgresql': '7.2.13',
      '@mikro-orm/mysql': '7.2.13',
      '@mikro-orm/sql': '7.2.13',
    },
    dx,
    s9: s9Targets,
    coldstart: coldstarts,
    phaseC,
  };
  await Deno.writeTextFile(
    join(RESULTS_DIR, 'summary.json'),
    JSON.stringify(summary, null, 2) + '\n',
  );
  console.log(`[summary] Wrote ${join(RESULTS_DIR, 'summary.json')}`);
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ['phase', 'profile', 'orm-mode', 'trials', 'engine'],
    default: {
      phase: 'all',
      profile: 'ceiling',
      'orm-mode': 'uow',
      trials: '30',
      engine: 'all',
    },
  });

  const signalHandler = () => {
    cleanupTrackedResources().finally(() => Deno.exit(130));
  };
  Deno.addSignalListener('SIGINT', signalHandler);
  Deno.addSignalListener('SIGTERM', signalHandler);

  const phase = String(args.phase);
  const profile = String(args.profile) as 'ceiling' | 'ramp' | 'steady' | 'smoke';
  const ormMode = String(args['orm-mode']) as 'uow' | 'lean';
  const trials = Number(args.trials) || 30;
  const engineArg = String(args.engine);
  const engines: Array<'postgres' | 'mysql'> = engineArg === 'postgres'
    ? ['postgres']
    : engineArg === 'mysql'
    ? ['mysql']
    : ['postgres', 'mysql'];

  try {
    if (phase === 'dx' || phase === 'all') {
      await runDxPhase();
    }
    if (phase === 's9' || phase === 'all') {
      for (const eng of engines) {
        await runS9Target(eng, 'uow');
        await runS9Target(eng, 'lean');
      }
    }
    if (phase === 'coldstart' || phase === 'all') {
      for (const eng of engines) {
        await runColdstartTarget(eng, trials);
      }
    }
    if (phase === 'phase-c' || phase === 'all') {
      for (const eng of engines) {
        await runPhaseCTarget(eng, ormMode, profile);
      }
    }
    await aggregateSummary();
  } finally {
    await cleanupTrackedResources();
  }
}
