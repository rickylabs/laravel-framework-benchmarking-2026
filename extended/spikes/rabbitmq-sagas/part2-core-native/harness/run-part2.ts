import { parseArgs } from 'jsr:@std/cli@^1/parse-args';
import { delay } from '@std/async';
import type {
  OutboxStatsSnapshot,
  SagaStatsSnapshot,
  TransportBackendKind,
  WorkerStatsSnapshot,
} from '../src/types.ts';

interface ConfigSpec {
  readonly id: string;
  readonly label: string;
  readonly backend: TransportBackendKind;
  readonly replicas: 1 | 2;
  readonly sidecar: 'none' | 'redis' | 'garnet' | 'rabbitmq';
}

const CONFIGS: readonly ConfigSpec[] = [
  { id: 'pg-cte-inproc', label: 'Single-CTE PG + In-Process', backend: 'inproc', replicas: 1, sidecar: 'none' },
  {
    id: 'pg-cte-listen-notify-1r',
    label: 'Single-CTE PG + PG LISTEN/NOTIFY (1r)',
    backend: 'pg-listen-notify',
    replicas: 1,
    sidecar: 'none',
  },
  {
    id: 'pg-cte-listen-notify-2r',
    label: 'Single-CTE PG + PG LISTEN/NOTIFY (2r)',
    backend: 'pg-listen-notify',
    replicas: 2,
    sidecar: 'none',
  },
  {
    id: 'pg-cte-redis-streams-1r',
    label: 'Single-CTE PG + Redis Streams (1r)',
    backend: 'redis-streams',
    replicas: 1,
    sidecar: 'redis',
  },
  {
    id: 'pg-cte-redis-streams-2r',
    label: 'Single-CTE PG + Redis Streams (2r)',
    backend: 'redis-streams',
    replicas: 2,
    sidecar: 'redis',
  },
  {
    id: 'pg-cte-garnet-lua-1r',
    label: 'Single-CTE PG + Garnet 2.2 Lua (1r)',
    backend: 'garnet-lua',
    replicas: 1,
    sidecar: 'garnet',
  },
  {
    id: 'pg-cte-garnet-lua-2r',
    label: 'Single-CTE PG + Garnet 2.2 Lua (2r)',
    backend: 'garnet-lua',
    replicas: 2,
    sidecar: 'garnet',
  },
  {
    id: 'pg-cte-rmq-classic-1r',
    label: 'Single-CTE PG + RabbitMQ Classic (1r)',
    backend: 'rabbitmq-classic',
    replicas: 1,
    sidecar: 'rabbitmq',
  },
  {
    id: 'pg-cte-rmq-classic-2r',
    label: 'Single-CTE PG + RabbitMQ Classic (2r)',
    backend: 'rabbitmq-classic',
    replicas: 2,
    sidecar: 'rabbitmq',
  },
];

const APP_IMAGE = 'spike-rabbit2-s3:latest';
const PG_IMAGE = 'postgres:18';
const REDIS_IMAGE = 'redis:7-alpine';
const GARNET_IMAGE = 'ghcr.io/microsoft/garnet:latest';
const RMQ_IMAGE = 'rabbitmq:4-alpine';
const DIND_HOST = 'framework-bench-dind';
const NET_NAME = 'spike-rabbit2-net';

const PREFIX = 'spike-rabbit2-';
const CONCURRENCY = 16;
const DURATION_MS = 4_000;
const WARMUP_REQUESTS = 64;
const COMP_COUNT = 25;

interface BenchResult {
  readonly id: string;
  readonly label: string;
  readonly backend: TransportBackendKind;
  readonly replicas: 1 | 2;
  readonly sidecar: ConfigSpec['sidecar'];
  readonly status: 'passed' | 'failed';
  readonly error?: string;
  readonly happy: {
    readonly requests: number;
    readonly errors: number;
    readonly durationMs: number;
    readonly workflowsPerSec: number;
    readonly transitionsPerSec: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly p99Ms: number;
    readonly avgMs: number;
  };
  readonly compensation: {
    readonly count: number;
    readonly compensated: number;
    readonly errors: number;
    readonly p50Ms: number;
    readonly p99Ms: number;
    readonly avgMs: number;
  };
  readonly delayedCrashRecovery: {
    readonly recovered: boolean;
    readonly recoveryMs: number;
    readonly postStats: SagaStatsSnapshot;
  };
  readonly unackedFailover?: {
    readonly recovered: boolean;
    readonly recoveryMs: number;
    readonly probeCount: number;
    readonly heldSagaId: string;
    readonly survivingReclaimed: number;
    readonly survivingRedelivered: number;
    readonly postStats: SagaStatsSnapshot;
  };
  readonly multiReplicaSplit?: {
    readonly app1Acked: number;
    readonly worker2Acked: number;
    readonly workerSharePct: number;
    readonly app1ByStep: Readonly<Record<string, number>>;
    readonly worker2ByStep: Readonly<Record<string, number>>;
  };
  readonly resources: {
    readonly appRamMib: number;
    readonly worker2RamMib: number;
    readonly pgRamMib: number;
    readonly sidecarRamMib: number;
    readonly wholeRamMib: number;
    readonly appImageMb: number;
    readonly wholeImageMb: number;
  };
  readonly garnetFallbackUsed?: boolean;
  readonly garnetFallbackReason?: string;
  readonly outboxStats: OutboxStatsSnapshot;
  readonly finalStats: SagaStatsSnapshot;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[idx]);
}

async function runDocker(args: readonly string[], allowFail = false): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command('docker', {
    args: [...args],
    env: { ...Deno.env.toObject(), DOCKER_HOST: `tcp://${DIND_HOST}:2375` },
    stdout: 'piped',
    stderr: 'piped',
  });
  const out = await cmd.output();
  const stdout = new TextDecoder().decode(out.stdout).trim();
  const stderr = new TextDecoder().decode(out.stderr).trim();
  if (out.code !== 0 && !allowFail) {
    throw new Error(`docker ${args.join(' ')} failed (${out.code}): ${stderr || stdout}`);
  }
  return { code: out.code, stdout, stderr };
}

async function cleanupAll(): Promise<void> {
  const list = await runDocker(['ps', '-aq', '--filter', `name=${PREFIX}`], true);
  const ids = list.stdout.split(/\s+/).filter(Boolean);
  if (ids.length > 0) {
    await runDocker(['rm', '-f', ...ids], true);
  }
  await runDocker(['network', 'rm', NET_NAME], true);
}

async function getPublishedPort(container: string, internalPort: number): Promise<number> {
  const res = await runDocker(['port', container, `${internalPort}/tcp`]);
  const line = res.stdout.split('\n')[0] ?? '';
  const portStr = line.split(':').pop() ?? '';
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`Invalid mapped port for ${container}:${internalPort}: ${res.stdout}`);
  }
  return port;
}

async function waitTcp(host: string, port: number, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const conn = await Deno.connect({ hostname: host, port });
      conn.close();
      return;
    } catch {
      await delay(200);
    }
  }
  throw new Error(`Timed out waiting for TCP ${host}:${port}`);
}

async function waitRespPing(host: string, port: number, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let conn: Deno.TcpConn | null = null;
    try {
      conn = await Deno.connect({ hostname: host, port });
      await conn.write(new TextEncoder().encode('*1\r\n$4\r\nPING\r\n'));
      const buf = new Uint8Array(64);
      const n = await conn.read(buf);
      const text = n ? new TextDecoder().decode(buf.subarray(0, n)) : '';
      if (text.includes('PONG')) return;
    } catch {
      // retry
    } finally {
      try {
        conn?.close();
      } catch {
        // ignore
      }
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for RESP PONG on ${host}:${port}`);
}

async function waitHttpUp(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/up`);
      await res.body?.cancel();
      if (res.ok) return;
    } catch {
      // retry
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for HTTP ${baseUrl}/up`);
}

function parseSizeToMib(raw: string): number {
  const m = raw.trim().match(/^([\d.]+)\s*([KMGT]i?B|B)$/i);
  if (!m) return 0;
  const val = Number.parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  switch (unit) {
    case 'B':
      return val / (1024 * 1024);
    case 'KB':
      return (val * 1000) / (1024 * 1024);
    case 'KIB':
      return val / 1024;
    case 'MB':
      return (val * 1000 * 1000) / (1024 * 1024);
    case 'MIB':
      return val;
    case 'GB':
      return (val * 1000 * 1000 * 1000) / (1024 * 1024);
    case 'GIB':
      return val * 1024;
    default:
      return val;
  }
}

async function sampleRamMib(containers: readonly string[]): Promise<Record<string, number>> {
  const res = await runDocker([
    'stats',
    '--no-stream',
    '--format',
    '{{.Name}}\t{{.MemUsage}}',
    ...containers,
  ]);
  const out: Record<string, number> = {};
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [name, usage] = line.split('\t');
    const usedPart = (usage ?? '').split('/')[0]?.trim() ?? '0B';
    out[name.trim()] = round2(parseSizeToMib(usedPart));
  }
  return out;
}

async function inspectImageMb(image: string): Promise<number> {
  const res = await runDocker(['image', 'inspect', image, '--format', '{{.Size}}']);
  const bytes = Number.parseInt(res.stdout, 10);
  return round2(bytes / (1000 * 1000));
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function discoverCpuPins(): Promise<{ infra: string; app1: string; worker2: string }> {
  const res = await runDocker([
    'run',
    '--rm',
    '--entrypoint',
    'sh',
    'mirror.gcr.io/library/debian:bookworm-slim',
    '-c',
    'cat /sys/fs/cgroup/cpuset.cpus.effective 2>/dev/null || awk "/Cpus_allowed_list/{print \\$2}" /proc/self/status',
  ], true);
  const cpus: number[] = [];
  for (const part of res.stdout.trim().split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf('-');
    if (dash >= 0) {
      const a = Number.parseInt(trimmed.slice(0, dash), 10);
      const b = Number.parseInt(trimmed.slice(dash + 1), 10);
      for (let i = a; i <= b; i++) cpus.push(i);
    } else {
      const n = Number.parseInt(trimmed, 10);
      if (Number.isFinite(n)) cpus.push(n);
    }
  }
  const unique = [...new Set(cpus)].sort((a, b) => a - b);
  if (unique.length >= 4) {
    return {
      app1: String(unique[0]),
      worker2: String(unique[1]),
      infra: `${unique[2]},${unique[3]}`,
    };
  }
  if (unique.length >= 2) {
    return {
      app1: String(unique[0]),
      worker2: String(unique[1]),
      infra: `${unique[0]},${unique[1]}`,
    };
  }
  return { app1: '', worker2: '', infra: '' };
}

async function runConfig(
  spec: ConfigSpec,
  cpuPins: { infra: string; app1: string; worker2: string },
): Promise<BenchResult> {
  console.log(`\n=== Running ${spec.id} (${spec.label}) ===`);
  await cleanupAll();
  await runDocker(['network', 'create', NET_NAME]);

  const pgName = `${PREFIX}pg`;
  const sidecarName = spec.sidecar === 'redis'
    ? `${PREFIX}redis`
    : spec.sidecar === 'garnet'
    ? `${PREFIX}garnet`
    : spec.sidecar === 'rabbitmq'
    ? `${PREFIX}rmq`
    : '';
  const appName = `${PREFIX}app`;
  const worker2Name = `${PREFIX}worker2`;

  try {
    const infraCpuArgs = cpuPins.infra ? [`--cpuset-cpus=${cpuPins.infra}`] : ['--cpus=2'];
    const app1CpuArgs = cpuPins.app1 ? [`--cpuset-cpus=${cpuPins.app1}`, '--cpus=1'] : ['--cpus=1'];
    const worker2CpuArgs = cpuPins.worker2 ? [`--cpuset-cpus=${cpuPins.worker2}`, '--cpus=1'] : ['--cpus=1'];

    // 1. Start PostgreSQL 18 on isolated infra CPUs
    await runDocker([
      'run', '-d', '--name', pgName, '--network', NET_NAME,
      '--network-alias', 'pg', ...infraCpuArgs,
      '-e', 'POSTGRES_USER=bench', '-e', 'POSTGRES_PASSWORD=bench', '-e', 'POSTGRES_DB=s3',
      PG_IMAGE,
    ]);
    for (let i = 0; i < 60; i++) {
      const ready = await runDocker(['exec', pgName, 'pg_isready', '-U', 'bench', '-d', 's3'], true);
      if (ready.code === 0) break;
      await delay(250);
    }

    // 2. Start optional sidecar on isolated infra CPUs
    if (spec.sidecar === 'redis') {
      await runDocker([
        'run', '-d', '--name', sidecarName, '--network', NET_NAME,
        '--network-alias', 'redis', ...infraCpuArgs, '-p', '0:6379',
        REDIS_IMAGE, '--save', '', '--appendonly', 'no',
      ]);
      const p = await getPublishedPort(sidecarName, 6379);
      await waitRespPing(DIND_HOST, p);
    } else if (spec.sidecar === 'garnet') {
      await runDocker([
        'run', '-d', '--name', sidecarName, '--network', NET_NAME,
        '--network-alias', 'garnet', ...infraCpuArgs, '-p', '0:6379',
        GARNET_IMAGE, '--lua', '--lua-transaction-mode',
      ]);
      const p = await getPublishedPort(sidecarName, 6379);
      await waitRespPing(DIND_HOST, p);
    } else if (spec.sidecar === 'rabbitmq') {
      await runDocker([
        'run', '-d', '--name', sidecarName, '--network', NET_NAME,
        '--network-alias', 'rmq', ...infraCpuArgs, '-p', '0:5672',
        '-e', 'RABBITMQ_DEFAULT_USER=bench', '-e', 'RABBITMQ_DEFAULT_PASS=bench',
        RMQ_IMAGE,
      ]);
      const p = await getPublishedPort(sidecarName, 5672);
      await waitTcp(DIND_HOST, p);
      for (let i = 0; i < 40; i++) {
        const diag = await runDocker(['exec', '-u', 'rabbitmq', sidecarName, 'rabbitmq-diagnostics', '-q', 'ping'], true);
        if (diag.code === 0) break;
        await delay(500);
      }
    }

    const dbUrl = 'postgres://bench:bench@pg:5432/s3';
    const redisUrl = 'redis://redis:6379';
    const garnetUrl = 'redis://garnet:6379';
    const amqpUrl = 'amqp://bench:bench@rmq:5672';

    // 3. Migrate schema
    await runDocker([
      'run', '--rm', '--network', NET_NAME,
      '-e', `DATABASE_URL=${dbUrl}`,
      '-e', `TRANSPORT_BACKEND=${spec.backend}`,
      '-e', 'S3_COMMAND=migrate',
      APP_IMAGE,
    ]);

    // 4. Start app-1 on cpuset=2 (1 App vCPU)
    const commonEnv = [
      '-e', `DATABASE_URL=${dbUrl}`,
      '-e', `REDIS_URL=${redisUrl}`,
      '-e', `GARNET_URL=${garnetUrl}`,
      '-e', `AMQP_URL=${amqpUrl}`,
      '-e', `TRANSPORT_BACKEND=${spec.backend}`,
      '-e', `MULTI_REPLICA=${spec.replicas === 2 ? '1' : '0'}`,
      '-e', 'WORKER_CONCURRENCY=16',
      '-e', 'WORKER_PREFETCH=4',
      '-e', `LEASE_MS=${spec.backend === 'pg-listen-notify' ? '600' : '500'}`,
      '-e', 'PG_POOL_MAX=24',
    ];

    await runDocker([
      'run', '-d', '--name', appName, '--network', NET_NAME,
      ...app1CpuArgs, '--memory=2g', '-p', '0:8000',
      '-e', 'APP_ROLE=all', '-e', 'REPLICA_ID=app-1',
      ...commonEnv,
      APP_IMAGE,
    ]);
    const appPort = await getPublishedPort(appName, 8000);
    const appUrl = `http://${DIND_HOST}:${appPort}`;
    await waitHttpUp(appUrl);

    let worker2Url = '';
    if (spec.replicas === 2) {
      await runDocker([
        'run', '-d', '--name', worker2Name, '--network', NET_NAME,
        ...worker2CpuArgs, '--memory=2g', '-p', '0:8000',
        '-e', 'APP_ROLE=worker', '-e', 'REPLICA_ID=worker-2',
        ...commonEnv,
        APP_IMAGE,
      ]);
      const w2Port = await getPublishedPort(worker2Name, 8000);
      worker2Url = `http://${DIND_HOST}:${w2Port}`;
      await waitHttpUp(worker2Url);
    }

    // 5. Warmup (64 requests @ c=16)
    let seq = 0;
    const postPublish = async (body: Record<string, unknown>) => {
      const t0 = performance.now();
      const res = await fetch(`${appUrl}/sagas/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      return { status: res.status, json, latencyMs: performance.now() - t0 };
    };

    const runWarmup = async () => {
      let nextIdx = 0;
      const workers = Array.from({ length: CONCURRENCY }, async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= WARMUP_REQUESTS) break;
          await postPublish({ chirpId: `warm-${spec.id}-${++seq}`, failStep3: false, delayMs: 0 });
        }
      });
      await Promise.all(workers);
    };
    await runWarmup();

    // Capture baseline stats before timed window
    const beforeStats = (await fetchJson<SagaStatsSnapshot>(`${appUrl}/stats`)).data;
    const beforeW1 = (await fetchJson<WorkerStatsSnapshot>(`${appUrl}/worker/stats`)).data;
    const beforeW2 = spec.replicas === 2
      ? (await fetchJson<WorkerStatsSnapshot>(`${worker2Url}/worker/stats`)).data
      : null;

    // 6. Timed Happy-Path Load (c=16, 4.0s)
    const latencies: number[] = [];
    let okCount = 0;
    let errCount = 0;
    const benchStart = performance.now();
    const benchEnd = benchStart + DURATION_MS;

    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (performance.now() < benchEnd) {
          const id = `bench-${spec.id}-${++seq}`;
          try {
            const r = await postPublish({ chirpId: id, failStep3: false, delayMs: 0 });
            if (r.status === 200 && r.json.status === 'completed') {
              okCount++;
              latencies.push(r.latencyMs);
            } else {
              errCount++;
            }
          } catch {
            errCount++;
          }
        }
      }),
    );
    const actualDurationMs = performance.now() - benchStart;

    // Drain verify
    const expectedCompleted = beforeStats.completedSagas + okCount;
    const drainDeadline = Date.now() + 10_000;
    let afterHappyStats = (await fetchJson<SagaStatsSnapshot>(`${appUrl}/stats`)).data;
    while (
      Date.now() < drainDeadline &&
      (afterHappyStats.runningSagas > 0 || afterHappyStats.completedSagas < expectedCompleted)
    ) {
      await delay(50);
      afterHappyStats = (await fetchJson<SagaStatsSnapshot>(`${appUrl}/stats`)).data;
    }

    if (afterHappyStats.leakedQuota !== 0 || afterHappyStats.reservedQuota !== 0) {
      throw new Error(`Leaked quota after happy load: ${JSON.stringify(afterHappyStats)}`);
    }
    if (
      afterHappyStats.completedSagas !== expectedCompleted ||
      afterHappyStats.activeChirps !== afterHappyStats.completedSagas ||
      afterHappyStats.auditRecords !== afterHappyStats.completedSagas
    ) {
      throw new Error(
        `Invariant mismatch after happy load: expected=${expectedCompleted}, stats=${JSON.stringify(afterHappyStats)}`,
      );
    }

    const sortedLat = [...latencies].sort((a, b) => a - b);
    const avgLat = latencies.length > 0
      ? round2(latencies.reduce((s, v) => s + v, 0) / latencies.length)
      : 0;
    const workflowsPerSec = round2((okCount / actualDurationMs) * 1000);
    const transitionsPerSec = round2(workflowsPerSec * 3);

    // Worker split & RAM snapshot while warm
    const afterW1 = (await fetchJson<WorkerStatsSnapshot>(`${appUrl}/worker/stats`)).data;
    const afterW2 = spec.replicas === 2
      ? (await fetchJson<WorkerStatsSnapshot>(`${worker2Url}/worker/stats`)).data
      : null;

    let multiReplicaSplit: BenchResult['multiReplicaSplit'];
    if (spec.replicas === 2 && beforeW2 && afterW2) {
      const a1 = afterW1.ackedCount - beforeW1.ackedCount;
      const a2 = afterW2.ackedCount - beforeW2.ackedCount;
      const tot = Math.max(1, a1 + a2);
      const diffSteps = (a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>) => ({
        step1_reserve_quota: (a.step1_reserve_quota ?? 0) - (b.step1_reserve_quota ?? 0),
        step2_persist_chirp: (a.step2_persist_chirp ?? 0) - (b.step2_persist_chirp ?? 0),
        step3_notify_audit: (a.step3_notify_audit ?? 0) - (b.step3_notify_audit ?? 0),
      });
      multiReplicaSplit = {
        app1Acked: a1,
        worker2Acked: a2,
        workerSharePct: round2((a2 / tot) * 100),
        app1ByStep: diffSteps(afterW1.byStep, beforeW1.byStep),
        worker2ByStep: diffSteps(afterW2.byStep, beforeW2.byStep),
      };
    }

    const activeContainers = [appName, pgName];
    if (spec.replicas === 2) activeContainers.push(worker2Name);
    if (sidecarName) activeContainers.push(sidecarName);
    const ramMap = await sampleRamMib(activeContainers);
    const appRamMib = ramMap[appName] ?? 0;
    const worker2RamMib = spec.replicas === 2 ? (ramMap[worker2Name] ?? 0) : 0;
    const pgRamMib = ramMap[pgName] ?? 0;
    const sidecarRamMib = sidecarName ? (ramMap[sidecarName] ?? 0) : 0;
    const wholeRamMib = round2(appRamMib + worker2RamMib + pgRamMib + sidecarRamMib);

    const appImageMb = await inspectImageMb(APP_IMAGE);
    const pgImageMb = await inspectImageMb(PG_IMAGE);
    const sidecarImageMb = spec.sidecar === 'redis'
      ? await inspectImageMb(REDIS_IMAGE)
      : spec.sidecar === 'garnet'
      ? await inspectImageMb(GARNET_IMAGE)
      : spec.sidecar === 'rabbitmq'
      ? await inspectImageMb(RMQ_IMAGE)
      : 0;
    const wholeImageMb = round2(appImageMb + pgImageMb + sidecarImageMb);

    // 7. 25x failStep3 compensation rollback check
    const compLat: number[] = [];
    let compOk = 0;
    let compErr = 0;
    for (let i = 0; i < COMP_COUNT; i++) {
      const id = `comp-${spec.id}-${++seq}`;
      const r = await postPublish({ chirpId: id, failStep3: true, delayMs: 0 });
      if (
        r.status === 200 &&
        r.json.status === 'compensated' &&
        Array.isArray(r.json.compensatedSteps) &&
        r.json.compensatedSteps.includes('release_chirp') &&
        r.json.compensatedSteps.includes('release_quota')
      ) {
        compOk++;
        compLat.push(r.latencyMs);
      } else {
        compErr++;
      }
    }
    const compSorted = [...compLat].sort((a, b) => a - b);
    const compAvg = compLat.length > 0 ? round2(compLat.reduce((s, v) => s + v, 0) / compLat.length) : 0;
    const afterCompStats = (await fetchJson<SagaStatsSnapshot>(`${appUrl}/stats`)).data;
    if (
      afterCompStats.leakedQuota !== 0 ||
      afterCompStats.reservedQuota !== 0 ||
      afterCompStats.compensatedSagas !== COMP_COUNT ||
      afterCompStats.activeChirps !== afterHappyStats.activeChirps
    ) {
      throw new Error(`Compensation invariant failure: ${JSON.stringify(afterCompStats)}`);
    }

    // 8. Delayed mid-flight kill -9 crash recovery (app-1 restart)
    const crashChirp = `crash-${spec.id}-${++seq}`;
    const crashSagaId = `saga-${crashChirp}`;
    const crashPost = await postPublish({ chirpId: crashChirp, failStep3: false, delayMs: 1200 });
    if (crashPost.status !== 202) {
      throw new Error(`Expected 202 for delayed crash saga, got ${crashPost.status}`);
    }
    const midDeadline = Date.now() + 8_000;
    while (Date.now() < midDeadline) {
      const s = await fetchJson<{ status: string; stepsCompleted: string[] }>(`${appUrl}/sagas/${crashSagaId}`);
      if (s.status === 200 && s.data.stepsCompleted.includes('persist_chirp')) {
        break;
      }
      await delay(10);
    }

    const killStart = performance.now();
    await runDocker(['kill', '-s', 'KILL', appName]);
    await runDocker(['start', appName]);
    const newAppPort = await getPublishedPort(appName, 8000);
    const restartedAppUrl = `http://${DIND_HOST}:${newAppPort}`;
    await waitHttpUp(restartedAppUrl);

    const recDeadline = Date.now() + 15_000;
    let delayedRecovered = false;
    while (Date.now() < recDeadline) {
      const s = await fetchJson<{ status: string }>(`${restartedAppUrl}/sagas/${crashSagaId}`);
      if (s.status === 200 && s.data.status === 'completed') {
        delayedRecovered = true;
        break;
      }
      await delay(30);
    }
    const delayedCrashRecoveryMs = round2(performance.now() - killStart);
    if (!delayedRecovered) {
      throw new Error(`Delayed crash saga ${crashSagaId} failed to complete within 15s`);
    }
    const postCrashStats = (await fetchJson<SagaStatsSnapshot>(`${restartedAppUrl}/stats`)).data;
    if (
      postCrashStats.leakedQuota !== 0 ||
      postCrashStats.completedSagas !== afterCompStats.completedSagas + 1 ||
      postCrashStats.activeChirps !== afterCompStats.activeChirps + 1
    ) {
      throw new Error(`Delayed crash stats invariant failure: ${JSON.stringify(postCrashStats)}`);
    }

    // 9. 2-replica unacked mid-Step2 worker-2 kill -9 failover recovery
    let unackedFailover: BenchResult['unackedFailover'];
    if (spec.replicas === 2) {
      const beforeFailW1 = (await fetchJson<WorkerStatsSnapshot>(`${restartedAppUrl}/worker/stats`)).data;
      let heldSagaId = '';
      let probeCount = 0;
      const probeSagas: string[] = [];

      for (let round = 0; round < 3 && !heldSagaId; round++) {
        const batchCount = 8;
        await Promise.all(
          Array.from({ length: batchCount }, async () => {
            const probeChirp = `failover-${spec.id}-${++seq}`;
            const probeSaga = `saga-${probeChirp}`;
            probeCount++;
            probeSagas.push(probeSaga);
            await fetch(`${restartedAppUrl}/sagas/publish`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                chirpId: probeChirp,
                failStep3: false,
                delayMs: 0,
                async: true,
                holdStep2Replica: 'worker-2',
                holdMs: 20_000,
              }),
            });
          }),
        );

        const holdWaitEnd = Date.now() + 1_500;
        while (Date.now() < holdWaitEnd) {
          const w2StatsRes = await fetchJson<WorkerStatsSnapshot>(`${worker2Url}/worker/stats`);
          if ((w2StatsRes.data.inflightStep2Sagas?.length ?? 0) > 0) {
            heldSagaId = w2StatsRes.data.inflightStep2Sagas![0] ?? '';
            if (heldSagaId) break;
          }
          const statsCheck = await fetchJson<SagaStatsSnapshot>(`${restartedAppUrl}/stats`);
          if (
            statsCheck.data.runningSagas === 0 &&
            statsCheck.data.completedSagas >= postCrashStats.completedSagas + probeCount
          ) {
            break; // entire batch landed on app-1; send another burst
          }
          await delay(15);
        }
      }

      if (!heldSagaId) {
        throw new Error(`Could not trap an inflight Step 2 on worker-2 within bursts for ${spec.id}`);
      }

      const failKillStart = performance.now();
      await runDocker(['kill', '-s', 'KILL', worker2Name]);

      const failoverDeadline = Date.now() + 15_000;
      let failoverRecovered = false;
      while (Date.now() < failoverDeadline) {
        const s = await fetchJson<{ status: string }>(`${restartedAppUrl}/sagas/${heldSagaId}`);
        if (s.status === 200 && s.data.status === 'completed') {
          failoverRecovered = true;
          break;
        }
        await delay(20);
      }
      const failoverMs = round2(performance.now() - failKillStart);
      if (!failoverRecovered) {
        throw new Error(`2-replica unacked failover did not recover ${heldSagaId} within 15s`);
      }

      // Wait for any remaining probes to finish cleanly
      const allProbesDeadline = Date.now() + 10_000;
      let postFailStats = (await fetchJson<SagaStatsSnapshot>(`${restartedAppUrl}/stats`)).data;
      while (
        Date.now() < allProbesDeadline &&
        (postFailStats.runningSagas > 0 ||
          postFailStats.completedSagas < postCrashStats.completedSagas + probeCount)
      ) {
        await delay(30);
        postFailStats = (await fetchJson<SagaStatsSnapshot>(`${restartedAppUrl}/stats`)).data;
      }
      if (
        postFailStats.leakedQuota !== 0 ||
        postFailStats.completedSagas !== postCrashStats.completedSagas + probeCount
      ) {
        throw new Error(`Post-failover invariant mismatch: ${JSON.stringify(postFailStats)}`);
      }
      const afterFailW1 = (await fetchJson<WorkerStatsSnapshot>(`${restartedAppUrl}/worker/stats`)).data;
      unackedFailover = {
        recovered: true,
        recoveryMs: failoverMs,
        probeCount,
        heldSagaId,
        survivingReclaimed: afterFailW1.reclaimedCount - beforeFailW1.reclaimedCount,
        survivingRedelivered: afterFailW1.redeliveredCount - beforeFailW1.redeliveredCount,
        postStats: postFailStats,
      };
    }

    const finalW1 = (await fetchJson<WorkerStatsSnapshot>(`${restartedAppUrl}/worker/stats`)).data;
    const outboxStats = (await fetchJson<OutboxStatsSnapshot>(`${restartedAppUrl}/outbox/stats`)).data;
    const finalStats = (await fetchJson<SagaStatsSnapshot>(`${restartedAppUrl}/stats`)).data;

    const result: BenchResult = {
      id: spec.id,
      label: spec.label,
      backend: spec.backend,
      replicas: spec.replicas,
      sidecar: spec.sidecar,
      status: 'passed',
      happy: {
        requests: okCount,
        errors: errCount,
        durationMs: round2(actualDurationMs),
        workflowsPerSec,
        transitionsPerSec,
        p50Ms: percentile(sortedLat, 50),
        p95Ms: percentile(sortedLat, 95),
        p99Ms: percentile(sortedLat, 99),
        avgMs: avgLat,
      },
      compensation: {
        count: COMP_COUNT,
        compensated: compOk,
        errors: compErr,
        p50Ms: percentile(compSorted, 50),
        p99Ms: percentile(compSorted, 99),
        avgMs: compAvg,
      },
      delayedCrashRecovery: {
        recovered: delayedRecovered,
        recoveryMs: delayedCrashRecoveryMs,
        postStats: postCrashStats,
      },
      ...(unackedFailover ? { unackedFailover } : {}),
      ...(multiReplicaSplit ? { multiReplicaSplit } : {}),
      resources: {
        appRamMib,
        worker2RamMib,
        pgRamMib,
        sidecarRamMib,
        wholeRamMib,
        appImageMb,
        wholeImageMb,
      },
      ...(finalW1.fallbackUsed !== undefined ? { garnetFallbackUsed: finalW1.fallbackUsed } : {}),
      ...(finalW1.fallbackReason ? { garnetFallbackReason: finalW1.fallbackReason } : {}),
      outboxStats,
      finalStats,
    };

    console.log(
      `[PASS] ${spec.id}: ${result.happy.workflowsPerSec} wf/s (${result.happy.transitionsPerSec} tr/s) | p50=${result.happy.p50Ms}ms p99=${result.happy.p99Ms}ms | compP99=${result.compensation.p99Ms}ms | crash=${result.delayedCrashRecovery.recoveryMs}ms${unackedFailover ? ` | failover=${unackedFailover.recoveryMs}ms` : ''}${multiReplicaSplit ? ` | w2Split=${multiReplicaSplit.workerSharePct}%` : ''} | RAM=${wholeRamMib} MiB | leaked=${finalStats.leakedQuota}`,
    );
    return result;
  } finally {
    await cleanupAll().catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args, {
    boolean: ['all'],
    string: ['only', 'out'],
  });

  const onlySet = args.only
    ? new Set(String(args.only).split(',').map((s) => s.trim()).filter(Boolean))
    : null;
  const targets = onlySet ? CONFIGS.filter((c) => onlySet.has(c.id)) : [...CONFIGS];
  if (targets.length === 0) {
    throw new Error(`No matching configs selected (available: ${CONFIGS.map((c) => c.id).join(', ')})`);
  }

  const outPath = args.out ??
    '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/rabbitmq-sagas/part2-summary.json';

  const cpuPins = await discoverCpuPins();
  console.log(`DinD CPU pins: app1=${cpuPins.app1} worker2=${cpuPins.worker2} infra=${cpuPins.infra}`);

  const results: BenchResult[] = [];
  for (const spec of targets) {
    try {
      results.push(await runConfig(spec, cpuPins));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[FAIL] ${spec.id}: ${msg}`);
      results.push({
        id: spec.id,
        label: spec.label,
        backend: spec.backend,
        replicas: spec.replicas,
        sidecar: spec.sidecar,
        status: 'failed',
        error: msg,
        happy: {
          requests: 0,
          errors: 1,
          durationMs: 0,
          workflowsPerSec: 0,
          transitionsPerSec: 0,
          p50Ms: 0,
          p95Ms: 0,
          p99Ms: 0,
          avgMs: 0,
        },
        compensation: { count: COMP_COUNT, compensated: 0, errors: COMP_COUNT, p50Ms: 0, p99Ms: 0, avgMs: 0 },
        delayedCrashRecovery: {
          recovered: false,
          recoveryMs: 0,
          postStats: {
            completedSagas: 0,
            compensatedSagas: 0,
            runningSagas: 0,
            reservedQuota: 0,
            activeChirps: 0,
            auditRecords: 0,
            leakedQuota: 0,
          },
        },
        resources: {
          appRamMib: 0,
          worker2RamMib: 0,
          pgRamMib: 0,
          sidecarRamMib: 0,
          wholeRamMib: 0,
          appImageMb: 0,
          wholeImageMb: 0,
        },
        outboxStats: {
          pendingCount: 0,
          dispatchedCount: 0,
          deadLetteredCount: 0,
          recoveredCount: 0,
          totalRows: 0,
        },
        finalStats: {
          completedSagas: 0,
          compensatedSagas: 0,
          runningSagas: 0,
          reservedQuota: 0,
          activeChirps: 0,
          auditRecords: 0,
          leakedQuota: 0,
        },
      });
    }
  }

  const passedCount = results.filter((r) => r.status === 'passed').length;
  const payload = {
    spike: 'sagas-core-native-part2',
    generatedAt: new Date().toISOString(),
    environment: {
      dindHost: DIND_HOST,
      appCpuBudget: '1 vCPU per replica (cpuset=2, worker2=3)',
      infraCpuBudget: '2 vCPU (cpuset=0-1)',
      concurrency: CONCURRENCY,
      durationMs: DURATION_MS,
      warmupRequests: WARMUP_REQUESTS,
      compensationCount: COMP_COUNT,
    },
    baselines: {
      'netscript-s3-postgres': { workflowsPerSec: 215.66, transitionsPerSec: 646.98, p50Ms: 70.07, p99Ms: 169.41, compP99Ms: 29.37, crashMs: 552.92, wholeRamMib: 200.84, wholeImageMb: 739.83 },
      'r-a-classic-pg': { workflowsPerSec: 173.05, transitionsPerSec: 519.15, p50Ms: 85.65, p99Ms: 157.13, compP99Ms: 21.82, unackedKill9Ms: 589.42, wholeRamMib: 329.21, wholeImageMb: 899.57 },
      'r-c-classic-redis': { workflowsPerSec: 551.46, transitionsPerSec: 1654.37, p50Ms: 27.03, p99Ms: 74.66, wholeRamMib: 269.91 },
      'nestjs-s3': { workflowsPerSec: 725.95, transitionsPerSec: 2177.85, p50Ms: 19.12, p99Ms: 58.30, crashMs: 2118.32, wholeRamMib: 152.98 },
      'laravel-rust-s3': { workflowsPerSec: 2680.51, transitionsPerSec: 8041.53, p50Ms: 4.89, p99Ms: 13.95, crashMs: 131.48, wholeRamMib: 85.44 },
    },
    passed: passedCount,
    total: results.length,
    results,
  };

  await Deno.mkdir(outPath.slice(0, outPath.lastIndexOf('/')), { recursive: true });
  await Deno.writeTextFile(outPath, JSON.stringify(payload, null, 2) + '\n');
  console.log(`\nWrote ${outPath} (${passedCount}/${results.length} passed)`);
  if (passedCount !== results.length) {
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
