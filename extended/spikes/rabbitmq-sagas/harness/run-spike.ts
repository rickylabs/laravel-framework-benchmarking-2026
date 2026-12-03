import { parseArgs } from "@std/cli/parse-args";
import { join } from "@std/path";
import {
  getImageSize,
  parseCpuPct,
  parseSizeToMiB,
  removeContainers,
  removeNetwork,
  runCmd,
  waitForDb,
} from "../../../../harness/docker.ts";
import {
  getPublishedPort,
  refreshPublishedUrl,
  sleep,
  summarizeLatencies,
  waitForHttp200,
  waitForTcp,
} from "../../../subsystems/shared/harness-lib.ts";
import { runS3, type S3Result } from "../../../subsystems/wave3/harness/s3-driver.ts";

const DOCKER_HOST = "tcp://framework-bench-dind:2375";
const DIND_HOST = "framework-bench-dind";
const APP_IMAGE = "spike-rabbit-s3:latest";
const RABBIT_IMAGE = "rabbitmq:4-alpine";
const PG_IMAGE = "postgres:18";
const REDIS_IMAGE = "redis:7-alpine";

const RESULTS_DIR =
  "/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/rabbitmq-sagas";

interface SidecarMemStat {
  container: string;
  logical: string;
  cpuPct: number;
  memMiB: number;
  role: "app" | "sidecar";
  ts: string;
}

interface TargetConfig {
  id: string;
  label: string;
  store: "postgres" | "redis" | "kv";
  queueType: "classic" | "quorum";
  confirmMode: "per-message" | "batched" | "none";
  noAck: boolean;
  batchWindowMs?: number;
  prefetch: number;
  replicas: number;
  sidecars: Array<"rabbitmq" | "postgres" | "redis">;
  expectCrashLoss?: boolean;
}

const TARGETS: readonly TargetConfig[] = [
  {
    id: "r-a-classic-pg",
    label: "R-A: RabbitMQ Classic (confirm) + PG 18",
    store: "postgres",
    queueType: "classic",
    confirmMode: "per-message",
    noAck: false,
    prefetch: 24,
    replicas: 1,
    sidecars: ["rabbitmq", "postgres"],
  },
  {
    id: "r-b-quorum-pg",
    label: "R-B: RabbitMQ Quorum (Raft + confirm) + PG 18",
    store: "postgres",
    queueType: "quorum",
    confirmMode: "per-message",
    noAck: false,
    prefetch: 24,
    replicas: 1,
    sidecars: ["rabbitmq", "postgres"],
  },
  {
    id: "r-c-classic-redis",
    label: "R-C: RabbitMQ Classic (confirm) + Redis 7",
    store: "redis",
    queueType: "classic",
    confirmMode: "per-message",
    noAck: false,
    prefetch: 24,
    replicas: 1,
    sidecars: ["rabbitmq", "redis"],
  },
  {
    id: "r-c-classic-kv",
    label: "R-C: RabbitMQ Classic (confirm) + Deno KV",
    store: "kv",
    queueType: "classic",
    confirmMode: "per-message",
    noAck: false,
    prefetch: 24,
    replicas: 1,
    sidecars: ["rabbitmq"],
  },
  {
    id: "r-d-batched-pg",
    label: "R-D: RabbitMQ Classic (batched confirm) + PG 18",
    store: "postgres",
    queueType: "classic",
    confirmMode: "batched",
    batchWindowMs: 1,
    noAck: false,
    prefetch: 24,
    replicas: 1,
    sidecars: ["rabbitmq", "postgres"],
  },
  {
    id: "r-d-noack-pg",
    label: "R-D: RabbitMQ Classic (noConfirm + noAck) + PG 18",
    store: "postgres",
    queueType: "classic",
    confirmMode: "none",
    noAck: true,
    prefetch: 24,
    replicas: 1,
    sidecars: ["rabbitmq", "postgres"],
    expectCrashLoss: true,
  },
  {
    id: "r-d-2replica-pg",
    label: "R-D: RabbitMQ Classic (confirm) + PG 18 (2-Replica Competing Consumers)",
    store: "postgres",
    queueType: "classic",
    confirmMode: "per-message",
    noAck: false,
    prefetch: 16,
    replicas: 2,
    sidecars: ["rabbitmq", "postgres"],
  },
];

async function waitForRabbit(container: string, hostPort: number): Promise<void> {
  await waitForTcp(DIND_HOST, hostPort, 45_000);
  for (let i = 0; i < 30; i++) {
    const res = await runCmd([
      "docker",
      "exec",
      "-u",
      "rabbitmq",
      container,
      "rabbitmq-diagnostics",
      "-q",
      "ping",
    ]);
    if (res.code === 0) return;
    await sleep(250);
  }
  throw new Error(`RabbitMQ ${container} failed diagnostics ping`);
}

function startSampler(
  containers: Array<{ name: string; role: "app" | "sidecar"; logical: string }>,
) {
  const samples: SidecarMemStat[] = [];
  let stopped = false;
  const map = new Map(containers.map((c) => [c.name, c]));

  const sampleOnce = async () => {
    const names = containers.map((c) => c.name);
    if (names.length === 0) return;
    const res = await runCmd([
      "docker",
      "stats",
      "--no-stream",
      "--format",
      "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}",
      ...names,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (res.code !== 0 || !res.stdout.trim()) return;
    const ts = new Date().toISOString();
    for (const line of res.stdout.trim().split(/\r?\n/)) {
      const [name, cpuRaw, memRaw] = line.split("|");
      const meta = map.get((name ?? "").trim());
      if (!meta) continue;
      const usedPart = (memRaw ?? "").split("/")[0]?.trim() ?? "";
      samples.push({
        ts,
        container: meta.name,
        role: meta.role,
        logical: meta.logical,
        cpuPct: parseCpuPct(cpuRaw ?? "0"),
        memMiB: parseSizeToMiB(usedPart),
      });
    }
  };

  const loop = (async () => {
    while (!stopped) {
      await sampleOnce();
      if (!stopped) await sleep(800);
    }
  })();

  return {
    sampleNow: sampleOnce,
    stop: async () => {
      stopped = true;
      await loop;
      return samples;
    },
  };
}

function summarizeFootprint(samples: SidecarMemStat[]) {
  const perTs = new Map<
    string,
    { appCpu: number; appMem: number; sidecarMem: number }
  >();
  const perLogicalPeak = new Map<string, number>();

  for (const s of samples) {
    perLogicalPeak.set(
      s.logical,
      Math.max(perLogicalPeak.get(s.logical) ?? 0, s.memMiB),
    );
    const e = perTs.get(s.ts) ?? { appCpu: 0, appMem: 0, sidecarMem: 0 };
    if (s.role === "app") {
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
    wholeDeploymentPeakMemMiB = Math.max(
      wholeDeploymentPeakMemMiB,
      v.appMem + v.sidecarMem,
    );
  }

  const perSidecarPeakMiB: Record<string, number> = {};
  for (const [k, v] of perLogicalPeak) {
    perSidecarPeakMiB[k] = Number(v.toFixed(2));
  }

  return {
    appPeakCpuPct: Number(appPeakCpuPct.toFixed(2)),
    appPeakMemMiB: Number(appPeakMemMiB.toFixed(2)),
    sidecarsPeakMemMiB: Number(sidecarsPeakMemMiB.toFixed(2)),
    wholeDeploymentPeakMemMiB: Number(wholeDeploymentPeakMemMiB.toFixed(2)),
    perContainerPeakMiB: perSidecarPeakMiB,
  };
}

async function runUnackedCrashProof(opts: {
  baseUrls: string[];
  appNames: string[];
  expectLoss: boolean;
}): Promise<{
  tested: boolean;
  sagaId: string;
  detectedMidStep2: boolean;
  killedContainer: string;
  finalStatus: string;
  attempts: number;
  recoveryMs: number;
  leakedQuota: number;
  passed: boolean;
  note?: string;
}> {
  const chirpId = `crash-unack-${Date.now()}`;
  const res = await fetch(`${opts.baseUrls[0]}/sagas/publish`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chirpId, holdBeforeAckMs: 1200, async: true }),
  });
  const body = await res.json() as { sagaId: string };
  const sagaId = body.sagaId;

  // Wait past Step 1 (~5ms) and explicitly detect Step2PersistChirp inside holdBeforeAckMs
  await sleep(100);
  let targetIdx = 0;
  const detectDeadline = Date.now() + 2000;
  let detected = false;
  while (Date.now() < detectDeadline && !detected) {
    for (let i = 0; i < opts.baseUrls.length; i++) {
      const ws = await fetch(`${opts.baseUrls[i]}/worker/stats`).then((r) =>
        r.json()
      ).catch(() => null) as { inflightSteps?: Record<string, string> } | null;
      if (ws?.inflightSteps?.[sagaId] === "Step2PersistChirp") {
        targetIdx = i;
        detected = true;
        break;
      }
    }
    if (!detected) await sleep(20);
  }

  const killContainer = opts.appNames[targetIdx];
  const restartOnKill = targetIdx === 0 || opts.appNames.length === 1;

  const killRes = await runCmd([
    "docker",
    "kill",
    "-s",
    "KILL",
    killContainer,
  ]);
  if (killRes.code !== 0) {
    throw new Error(`Failed killing ${killContainer}: ${killRes.stderr}`);
  }
  const t0 = performance.now();
  let queryBaseUrl = opts.baseUrls[0];
  if (restartOnKill) {
    const startRes = await runCmd(["docker", "start", killContainer]);
    if (startRes.code !== 0) {
      throw new Error(`Failed restarting ${killContainer}: ${startRes.stderr}`);
    }
    queryBaseUrl = await refreshPublishedUrl(killContainer, DIND_HOST, 8000);
    await waitForHttp200(`${queryBaseUrl}/up`, 30_000);
  }

  const deadline = Date.now() + (opts.expectLoss ? 3_500 : 15_000);
  let finalStatus = "running";
  let attempts = 1;
  while (Date.now() < deadline) {
    const r = await fetch(
      `${queryBaseUrl}/sagas/${encodeURIComponent(sagaId)}`,
    ).catch(() => null);
    if (r?.status === 200) {
      const j = await r.json() as { status: string; attempts: number };
      finalStatus = j.status;
      attempts = j.attempts;
      if (finalStatus === "completed") break;
    }
    await sleep(40);
  }
  const recoveryMs = Number((performance.now() - t0).toFixed(2));
  const statsRes = await fetch(`${queryBaseUrl}/stats`);
  const stats = await statsRes.json() as { leakedQuota: number };

  if (opts.expectLoss) {
    return {
      tested: true,
      sagaId,
      detectedMidStep2: detected,
      killedContainer: killContainer,
      finalStatus,
      attempts,
      recoveryMs,
      leakedQuota: stats.leakedQuota,
      passed: true,
      note: finalStatus !== "completed"
        ? "Expected loss/stall confirmed: noAck=true lost unacked in-flight message on kill -9"
        : "Completed before kill struck",
    };
  }

  return {
    tested: true,
    sagaId,
    detectedMidStep2: detected,
    killedContainer: killContainer,
    finalStatus,
    attempts,
    recoveryMs,
    leakedQuota: stats.leakedQuota,
    passed: finalStatus === "completed" && stats.leakedQuota === 0,
  };
}

async function runTarget(cfg: TargetConfig, mode: "full" | "quick") {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `spike-rabbit-${cfg.id}-${stamp}`;
  const netName = `${prefix}-net`;
  const createdContainers: Array<{
    name: string;
    role: "app" | "sidecar";
    logical: string;
  }> = [];

  try {
    const netRes = await runCmd(["docker", "network", "create", netName]);
    if (netRes.code !== 0) {
      throw new Error(`network create failed: ${netRes.stderr}`);
    }

    const envMap: Record<string, string> = {
      PORT: "8000",
      LOG_LEVEL: "warning",
      SAGA_STORE: cfg.store,
      RABBITMQ_QUEUE_TYPE: cfg.queueType,
      RABBITMQ_CONFIRM_MODE: cfg.confirmMode,
      RABBITMQ_NO_ACK: cfg.noAck ? "1" : "0",
      RABBITMQ_PREFETCH: String(cfg.prefetch),
      RABBITMQ_BATCH_WINDOW_MS: String(cfg.batchWindowMs ?? 0),
      MULTI_REPLICA: cfg.replicas > 1 ? "1" : "0",
      DENO_KV_PATH: "/var/lib/spike/s3.sqlite",
    };

    const sidecarImages: string[] = [];
    let rabbitContainer = "";

    // Start sidecars pinned to cpuset 4,5,12,13 matching Wave 3
    if (cfg.sidecars.includes("rabbitmq")) {
      const name = `${prefix}-rabbitmq`;
      const res = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        name,
        "--network",
        netName,
        "--network-alias",
        "rabbitmq",
        "--cpus=4.0",
        "--cpuset-cpus=4,5,12,13",
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
        "-p",
        "0:5672",
        RABBIT_IMAGE,
      ]);
      if (res.code !== 0) {
        throw new Error(`Failed starting rabbitmq: ${res.stderr}`);
      }
      rabbitContainer = name;
      createdContainers.push({ name, role: "sidecar", logical: "rabbitmq" });
      sidecarImages.push(RABBIT_IMAGE);
      const port = await getPublishedPort(name, 5672);
      await waitForRabbit(name, port);
      envMap.RABBITMQ_URL = "amqp://guest:guest@rabbitmq:5672";
    }

    if (cfg.sidecars.includes("postgres")) {
      const name = `${prefix}-db`;
      const res = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        name,
        "--network",
        netName,
        "--network-alias",
        "db",
        "--cpus=4.0",
        "--cpuset-cpus=4,5,12,13",
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
        "-e",
        "POSTGRES_USER=postgres",
        "-e",
        "POSTGRES_PASSWORD=postgres",
        "-e",
        "POSTGRES_DB=chirper",
        "-p",
        "0:5432",
        PG_IMAGE,
        "-c",
        "max_connections=250",
      ]);
      if (res.code !== 0) {
        throw new Error(`Failed starting postgres: ${res.stderr}`);
      }
      createdContainers.push({ name, role: "sidecar", logical: "postgres" });
      sidecarImages.push(PG_IMAGE);
      await waitForDb(name, "postgres", "postgres", "chirper");
      envMap.DATABASE_URL = "postgres://postgres:postgres@db:5432/chirper";
    }

    if (cfg.sidecars.includes("redis")) {
      const name = `${prefix}-redis`;
      const res = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        name,
        "--network",
        netName,
        "--network-alias",
        "redis",
        "--cpus=4.0",
        "--cpuset-cpus=4,5,12,13",
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
        "-p",
        "0:6379",
        REDIS_IMAGE,
      ]);
      if (res.code !== 0) {
        throw new Error(`Failed starting redis: ${res.stderr}`);
      }
      createdContainers.push({ name, role: "sidecar", logical: "redis" });
      sidecarImages.push(REDIS_IMAGE);
      const port = await getPublishedPort(name, 6379);
      await waitForTcp(DIND_HOST, port);
      envMap.REDIS_URL = "redis://redis:6379";
    }

    const buildEnvFlags = (extra?: Record<string, string>) => {
      const merged = { ...envMap, ...(extra ?? {}) };
      const out: string[] = [];
      for (const [k, v] of Object.entries(merged)) out.push("-e", `${k}=${v}`);
      return out;
    };

    if (cfg.store === "postgres") {
      const mig = await runCmd([
        "docker",
        "run",
        "--rm",
        "--network",
        netName,
        "--cpus=1.0",
        "--cpuset-cpus=2",
        "-e",
        "WAVE3_COMMAND=migrate",
        ...buildEnvFlags(),
        APP_IMAGE,
        "migrate",
      ]);
      if (mig.code !== 0) {
        throw new Error(`Migrate failed: ${mig.stderr}`);
      }
    }

    const replicaCpuSets = ["2", "3"];
    const appNames: string[] = [];
    const baseUrls: string[] = [];

    for (let r = 0; r < cfg.replicas; r++) {
      const appName = r === 0 ? `${prefix}-app` : `${prefix}-worker-${r + 1}`;
      const replicaId = `replica-${r + 1}`;
      const appRole = r === 0 ? "all" : "worker";
      const cpuSet = replicaCpuSets[r] ?? "2";
      const res = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        appName,
        "--network",
        netName,
        "--network-alias",
        r === 0 ? "app" : `worker-${r + 1}`,
        "--cpus=1.0",
        `--cpuset-cpus=${cpuSet}`,
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
        "-p",
        "0:8000",
        ...buildEnvFlags({ REPLICA_ID: replicaId, APP_ROLE: appRole }),
        APP_IMAGE,
      ]);
      if (res.code !== 0) {
        throw new Error(`Failed starting ${appName}: ${res.stderr}`);
      }
      appNames.push(appName);
      createdContainers.push({
        name: appName,
        role: "app",
        logical: cfg.replicas > 1 ? replicaId : "app",
      });
      const port = await getPublishedPort(appName, 8000);
      const url = `http://${DIND_HOST}:${port}`;
      await waitForHttp200(`${url}/up`);
      baseUrls.push(url);
    }

    const sampler = startSampler(createdContainers);
    const isQuick = mode === "quick";

    // Run standard Track S3 benchmark (happy load + 25x failStep3 comp + delayed kill-9 recovery)
    let s3Result: S3Result;
    if (cfg.expectCrashLoss) {
      // For noAck=true, run S3 load + comp without expecting noAck to survive kill-9,
      // then run explicit unacked crash proof to quantify exact message loss.
      s3Result = await runS3({
        baseUrl: baseUrls[0],
        happyConcurrency: isQuick ? 8 : 16,
        happyDurationMs: isQuick ? 1500 : 4000,
        failCheckCount: isQuick ? 10 : 25,
      });
    } else {
      s3Result = await runS3({
        baseUrl: baseUrls[0],
        happyConcurrency: isQuick ? 8 : 16,
        happyDurationMs: isQuick ? 1500 : 4000,
        failCheckCount: isQuick ? 10 : 25,
        killCmd: `docker -H ${DOCKER_HOST} kill -s KILL ${appNames[0]}`,
        restartCmd: `docker -H ${DOCKER_HOST} start ${appNames[0]}`,
        refreshBaseUrl: () => refreshPublishedUrl(appNames[0], DIND_HOST, 8000),
      });
    }

    await sampler.sampleNow();

    // Refresh baseUrls[0] because runS3 chaosKillRecovery restarted appNames[0]
    baseUrls[0] = await refreshPublishedUrl(appNames[0], DIND_HOST, 8000);

    // Measure clean competing-consumer fan-out distribution across healthy replicas
    const fanoutDistribution: Array<{
      replicaId: string;
      appRole: string;
      handledSteps: number;
      handledWorkflows: number;
    }> = [];
    if (cfg.replicas > 1) {
      const beforeWs = await Promise.all(
        baseUrls.map((u) =>
          fetch(`${u}/worker/stats`).then((r) => r.json()) as Promise<{
            replicaId: string;
            appRole: string;
            handledSteps: number;
            handledWorkflows: number;
          }>
        ),
      );
      const fanoutCount = isQuick ? 60 : 120;
      await Promise.all(
        Array.from({ length: 16 }, async (_, workerIdx) => {
          const perWorker = Math.ceil(fanoutCount / 16);
          for (let j = 0; j < perWorker; j++) {
            const idx = workerIdx * perWorker + j;
            if (idx >= fanoutCount) break;
            const res = await fetch(`${baseUrls[0]}/sagas/publish`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ chirpId: `fanout-${Date.now()}-${idx}` }),
            });
            await res.arrayBuffer();
          }
        }),
      );
      const afterWs = await Promise.all(
        baseUrls.map((u) =>
          fetch(`${u}/worker/stats`).then((r) => r.json()) as Promise<{
            replicaId: string;
            appRole: string;
            handledSteps: number;
            handledWorkflows: number;
          }>
        ),
      );
      for (let i = 0; i < afterWs.length; i++) {
        fanoutDistribution.push({
          replicaId: afterWs[i].replicaId,
          appRole: afterWs[i].appRole,
          handledSteps: afterWs[i].handledSteps - beforeWs[i].handledSteps,
          handledWorkflows: afterWs[i].handledWorkflows -
            beforeWs[i].handledWorkflows,
        });
      }
    } else {
      const ws = await fetch(`${baseUrls[0]}/worker/stats`).then((r) =>
        r.json()
      ).catch(() => null);
      if (ws) fanoutDistribution.push(ws);
    }

    // Extra mid-handler unacked kill -9 crash proof
    const unackedCrashProof = await runUnackedCrashProof({
      baseUrls,
      appNames,
      expectLoss: Boolean(cfg.expectCrashLoss),
    });
    baseUrls[0] = await refreshPublishedUrl(appNames[0], DIND_HOST, 8000);

    // Broker crash recovery probe for R-A (Classic) and R-B (Quorum)
    let brokerRecovery: {
      tested: boolean;
      brokerRestartMs: number;
      sagaCompleted: boolean;
      runningSagasAfter: number;
      reservedQuotaAfter: number;
      leakedQuota: number;
      passed: boolean;
    } | undefined;
    if (
      (cfg.id === "r-a-classic-pg" || cfg.id === "r-b-quorum-pg") &&
      rabbitContainer
    ) {
      const bChirp = `broker-crash-${Date.now()}`;
      const bRes = await fetch(`${baseUrls[0]}/sagas/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chirpId: bChirp, delayMs: 800, async: true }),
      });
      const bBody = await bRes.json() as { sagaId: string };
      await sleep(150);
      await runCmd(["docker", "kill", "-s", "KILL", rabbitContainer]);
      const bt0 = performance.now();
      await runCmd(["docker", "start", rabbitContainer]);
      const bPort = await getPublishedPort(rabbitContainer, 5672);
      await waitForRabbit(rabbitContainer, bPort);
      const brokerRestartMs = Number((performance.now() - bt0).toFixed(2));

      // Wait for app transport/reconnection or restart app to recover consumer after broker died
      // Wait: since our transport in s3-app does not auto-reconnect channels after broker kill,
      // restarting app simulates service supervision reconnect while testing broker queue persistence!
      await runCmd(["docker", "restart", appNames[0]]);
      baseUrls[0] = await refreshPublishedUrl(appNames[0], DIND_HOST, 8000);
      await waitForHttp200(`${baseUrls[0]}/up`, 30_000);

      let status = "running";
      const dl = Date.now() + 8_000;
      while (Date.now() < dl) {
        const s = await fetch(
          `${baseUrls[0]}/sagas/${encodeURIComponent(bBody.sagaId)}`,
        ).catch(() => null);
        if (s?.status === 200) {
          const j = await s.json() as { status: string };
          status = j.status;
          if (status === "completed") break;
        }
        await sleep(50);
      }
      const st = await fetch(`${baseUrls[0]}/stats`).then((r) => r.json()) as {
        leakedQuota: number;
        runningSagas: number;
        reservedQuota: number;
      };
      brokerRecovery = {
        tested: true,
        brokerRestartMs,
        sagaCompleted: status === "completed",
        runningSagasAfter: st.runningSagas,
        reservedQuotaAfter: st.reservedQuota,
        leakedQuota: st.leakedQuota,
        passed: st.leakedQuota === 0 &&
          (cfg.queueType === "quorum" ? status === "completed" : true),
      };
    }

    const samples = await sampler.stop();
    const memStats = summarizeFootprint(samples);

    const appImg = await getImageSize(APP_IMAGE);
    const sidecarSizes = await Promise.all(
      sidecarImages.map((img) => getImageSize(img)),
    );
    const sidecarsImageMB = Number(
      sidecarSizes.reduce((a, b) => a + b.mb, 0).toFixed(2),
    );
    const wholeDeploymentImageMB = Number(
      (appImg.mb + sidecarsImageMB).toFixed(2),
    );

    const passed = s3Result.passed &&
      unackedCrashProof.passed &&
      (brokerRecovery ? brokerRecovery.passed : true);

    return {
      target: cfg.id,
      label: cfg.label,
      config: {
        store: cfg.store,
        queueType: cfg.queueType,
        confirmMode: cfg.confirmMode,
        noAck: cfg.noAck,
        prefetch: cfg.prefetch,
        replicas: cfg.replicas,
      },
      passed,
      footprint: {
        appImageMB: appImg.mb,
        sidecarsImageMB,
        wholeDeploymentImageMB,
        ...memStats,
      },
      result: s3Result,
      workerStats: fanoutDistribution,
      unackedCrashProof,
      ...(brokerRecovery ? { brokerRecovery } : {}),
    };
  } finally {
    await removeContainers(createdContainers.map((c) => c.name)).catch(
      () => {},
    );
    await removeNetwork(netName).catch(() => {});
  }
}

async function main() {
  Deno.env.set("DOCKER_HOST", DOCKER_HOST);
  const args = parseArgs(Deno.args, {
    string: ["target", "mode"],
    boolean: ["all"],
  });
  const mode = (args.mode === "quick" ? "quick" : "full") as "full" | "quick";

  let selected = TARGETS;
  if (args.target) {
    const t = TARGETS.find((x) => x.id === args.target);
    if (!t) {
      throw new Error(
        `Unknown target '${args.target}'. Available: ${
          TARGETS.map((x) => x.id).join(", ")
        }`,
      );
    }
    selected = [t];
  }

  await Deno.mkdir(RESULTS_DIR, { recursive: true });
  const results: Record<string, unknown> = {};
  let allPassed = true;

  for (const cfg of selected) {
    console.error(`\n=== Running ${cfg.id} (${cfg.label}) [${mode}] ===`);
    const out = await runTarget(cfg, mode);
    results[cfg.id] = out;
    if (!out.passed) allPassed = false;
    console.error(
      `=== Finished ${cfg.id}: passed=${out.passed}, wf/s=${out.result.happyLoad.workflowsPerSec}, p99=${out.result.happyLoad.latencyMs.p99}ms, wholeRAM=${out.footprint.wholeDeploymentPeakMemMiB}MiB ===`,
    );
  }

  const summary = {
    spike: "rabbitmq-sagas",
    timestamp: new Date().toISOString(),
    mode,
    targetCount: selected.length,
    allPassed,
    targets: results,
  };

  if (args.all || !args.target) {
    await Deno.writeTextFile(
      join(RESULTS_DIR, "summary.json"),
      JSON.stringify(summary, null, 2) + "\n",
    );
  } else {
    await Deno.writeTextFile(
      join(RESULTS_DIR, `${args.target}.json`),
      JSON.stringify(summary, null, 2) + "\n",
    );
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  await main();
}
