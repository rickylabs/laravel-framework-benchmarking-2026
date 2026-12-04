import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { exists } from "jsr:@std/fs@^1.0.14/exists";
import { join, resolve } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../../harness/apps.ts";
import {
  DEFAULT_DOCKER_HOST,
  dockerOutput,
  getImageSize,
  imageExists,
  parseCpuPct,
  parseSizeToMiB,
  removeContainers,
  removeNetwork,
  runCmd,
  waitForDb,
} from "../../../../harness/docker.ts";
import { runS4 } from "./s4-driver.ts";
import { runS5 } from "./s5-driver.ts";
import { runS7 } from "./s7-driver.ts";
import { runS9 } from "./s9-driver.ts";

export type Wave1Track = "s4" | "s5" | "s7" | "s9";

export interface Wave1SidecarSpec {
  name: string;
  image: string;
  cmd?: string[];
  env?: Record<string, string>;
  ports?: number[];
  envVar?: string;
  envValue?: string;
  readiness?:
    | { kind: "tcp"; port: number }
    | {
      kind: "db";
      dbKind: "postgres" | "mysql";
      password: string;
      dbName: string;
    };
}

export interface Wave1TargetConfig {
  id: string;
  track: Wave1Track;
  stack: string;
  variant: string;
  dir: string;
  dockerfile: string;
  buildContext: string;
  image: string;
  cmd?: string[];
  migrateCmd?: string[];
  sidecars: Array<string | Wave1SidecarSpec>;
  env?: Record<string, string>;
}

export interface Wave1StacksFile {
  sidecarPresets: Record<string, Wave1SidecarSpec>;
  targets: Record<string, Wave1TargetConfig>;
}

export interface Wave1Manifest {
  targets?: Record<string, Partial<Wave1TargetConfig>>;
  tracks?: Partial<Record<Wave1Track, Partial<Wave1TargetConfig>>>;
  dockerfile?: string;
  buildContext?: string;
  image?: string;
  cmd?: string[];
  migrateCmd?: string[];
  sidecars?: Array<string | Wave1SidecarSpec>;
  env?: Record<string, string>;
}

export interface ResolvedWave1Target {
  id: string;
  track: Wave1Track;
  stack: string;
  variant: string;
  dirAbs: string;
  dockerfileAbs: string;
  buildContextAbs: string;
  image: string;
  cmd: string[];
  migrateCmd: string[] | null;
  sidecars: Wave1SidecarSpec[];
  env: Record<string, string>;
}

export interface Wave1CpuPlan {
  appCpus: string;
  appCpuSet: string;
  infraCpus: string;
  infraCpuSet: string;
}

export function getWave1CpuPlan(): Wave1CpuPlan {
  return {
    appCpus: "1.0",
    appCpuSet: "2",
    infraCpus: "4.0",
    infraCpuSet: "4,5,12,13",
  };
}

export function resolveWave1DockerHost(flagValue?: string): string {
  if (flagValue && flagValue.trim().length > 0) {
    return flagValue.trim();
  }
  const envHost = Deno.env.get("DOCKER_HOST")?.trim() ?? "";
  if (envHost && !envHost.includes("netscript-dind")) {
    return envHost;
  }
  return DEFAULT_DOCKER_HOST;
}

export function extractHostFromDockerHost(dockerHost: string): string {
  if (dockerHost.startsWith("tcp://")) {
    const rest = dockerHost.slice("tcp://".length);
    const colon = rest.indexOf(":");
    return colon === -1 ? rest : rest.slice(0, colon);
  }
  return "127.0.0.1";
}

export async function loadWave1Stacks(): Promise<Wave1StacksFile> {
  const path = join(
    REPO_ROOT,
    "extended",
    "subsystems",
    "wave1",
    "harness",
    "stacks.json",
  );
  return JSON.parse(await Deno.readTextFile(path)) as Wave1StacksFile;
}

export async function resolveWave1Target(
  id: string,
): Promise<ResolvedWave1Target> {
  const sf = await loadWave1Stacks();
  const base = sf.targets[id];
  if (!base) {
    throw new Error(
      `Unknown Wave1 target '${id}'. Available: ${
        Object.keys(sf.targets).join(", ")
      }`,
    );
  }

  let override: Partial<Wave1TargetConfig> = {};
  const manifestCandidates = [
    join(REPO_ROOT, base.dir, "wave1-manifest.json"),
    join(
      REPO_ROOT,
      "extended",
      "subsystems",
      "wave1",
      base.stack,
      "wave1-manifest.json",
    ),
  ];
  for (const cand of manifestCandidates) {
    if (await exists(cand)) {
      const m = JSON.parse(await Deno.readTextFile(cand)) as Wave1Manifest;
      const tracked = m.tracks?.[base.track] ?? {};
      const targeted = m.targets?.[id] ?? {};
      override = {
        ...override,
        ...(m.dockerfile ? { dockerfile: m.dockerfile } : {}),
        ...(m.buildContext ? { buildContext: m.buildContext } : {}),
        ...(m.image ? { image: m.image } : {}),
        ...(m.cmd ? { cmd: m.cmd } : {}),
        ...(m.migrateCmd ? { migrateCmd: m.migrateCmd } : {}),
        ...(m.sidecars ? { sidecars: m.sidecars } : {}),
        ...tracked,
        ...targeted,
        env: {
          ...(base.env ?? {}),
          ...(m.env ?? {}),
          ...(tracked.env ?? {}),
          ...(targeted.env ?? {}),
        },
      };
      break;
    }
  }

  const rawSidecars = override.sidecars ?? base.sidecars ?? [];
  const sidecars: Wave1SidecarSpec[] = rawSidecars.map((entry) => {
    if (typeof entry === "string") {
      const preset = sf.sidecarPresets[entry];
      if (!preset) {
        throw new Error(
          `Unknown Wave1 sidecar preset '${entry}' in target '${id}'`,
        );
      }
      return { ...preset };
    }
    return entry;
  });

  const dockerfileRel = override.dockerfile ?? base.dockerfile;
  const buildContextRel = override.buildContext ?? base.buildContext;

  return {
    id: base.id,
    track: base.track,
    stack: base.stack,
    variant: base.variant,
    dirAbs: join(REPO_ROOT, base.dir),
    dockerfileAbs: resolve(REPO_ROOT, dockerfileRel),
    buildContextAbs: resolve(REPO_ROOT, buildContextRel),
    image: override.image ?? base.image,
    cmd: override.cmd ?? base.cmd ?? [],
    migrateCmd: override.migrateCmd ?? base.migrateCmd ?? null,
    sidecars,
    env: { ...(base.env ?? {}), ...(override.env ?? {}) },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function getPublishedPort(
  container: string,
  containerPort: number,
): Promise<number> {
  const out = await dockerOutput(["port", container, `${containerPort}/tcp`]);
  const line = out.trim().split(/\r?\n/)[0] ?? "";
  const idx = line.lastIndexOf(":");
  if (idx === -1) {
    throw new Error(
      `No published port for ${container}:${containerPort} -> '${out}'`,
    );
  }
  const port = Number(line.slice(idx + 1).trim());
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid port '${line}' for ${container}:${containerPort}`);
  }
  return port;
}

async function waitForTcp(
  host: string,
  port: number,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const c = await Deno.connect({ hostname: host, port });
      c.close();
      return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error(`Timed out waiting for TCP ${host}:${port}`);
}

async function waitForHttp200(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        await res.arrayBuffer();
        if (res.status === 200) return;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // retry
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for HTTP 200 at ${url}`);
}

interface StatSample {
  ts: string;
  container: string;
  role: "app" | "sidecar";
  logical: string;
  cpuPct: number;
  memMiB: number;
  pids: number;
}

async function sampleContainerRssMiB(
  containerName: string,
): Promise<number | null> {
  const res = await runCmd([
    "docker",
    "stats",
    "--no-stream",
    "--format",
    "{{.MemUsage}}",
    containerName,
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  if (res.code !== 0 || !res.stdout.trim()) return null;
  const usedPart = (res.stdout.trim().split("/")[0] ?? "").trim();
  return Number(parseSizeToMiB(usedPart).toFixed(2));
}

function startStatsSampler(
  containers: Array<{ name: string; role: "app" | "sidecar"; logical: string }>,
  outJsonlPath: string,
): { stop: () => Promise<StatSample[]> } {
  const samples: StatSample[] = [];
  let stopped = false;
  const map = new Map(containers.map((c) => [c.name, c]));

  const loop = (async () => {
    while (!stopped) {
      const names = containers.map((c) => c.name);
      if (names.length > 0) {
        const res = await runCmd([
          "docker",
          "stats",
          "--no-stream",
          "--format",
          "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.PIDs}}",
          ...names,
        ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
        if (res.code === 0 && res.stdout.trim().length > 0) {
          const ts = new Date().toISOString();
          const lines: string[] = [];
          for (const line of res.stdout.trim().split(/\r?\n/)) {
            const parts = line.split("|");
            if (parts.length < 4) continue;
            const [name, cpuRaw, memRaw, pidsRaw] = parts;
            const meta = map.get(name.trim());
            if (!meta) continue;
            const usedPart = (memRaw.split("/")[0] ?? "").trim();
            const sample: StatSample = {
              ts,
              container: meta.name,
              role: meta.role,
              logical: meta.logical,
              cpuPct: parseCpuPct(cpuRaw),
              memMiB: parseSizeToMiB(usedPart),
              pids: Number(pidsRaw.trim()) || 0,
            };
            samples.push(sample);
            lines.push(JSON.stringify(sample));
          }
          if (lines.length > 0) {
            await Deno.writeTextFile(outJsonlPath, lines.join("\n") + "\n", {
              append: true,
            });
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

function summarizeStats(samples: StatSample[]) {
  const perTs = new Map<
    string,
    { appCpu: number; appMem: number; sidecarMem: number }
  >();
  for (const s of samples) {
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
  return {
    appPeakCpuPct: Number(appPeakCpuPct.toFixed(2)),
    appPeakMemMiB: Number(appPeakMemMiB.toFixed(2)),
    sidecarsPeakMemMiB: Number(sidecarsPeakMemMiB.toFixed(2)),
    wholeDeploymentPeakMemMiB: Number(wholeDeploymentPeakMemMiB.toFixed(2)),
  };
}

async function ensureSidecarImage(image: string): Promise<string> {
  if (await imageExists(image)) return image;
  const pull = await runCmd(["docker", "pull", image], { inherit: true });
  if (pull.code === 0) return image;
  if (image === "ghcr.io/microsoft/garnet:latest") {
    const fallback = "ghcr.io/microsoft/garnet:2.2.14";
    if (await imageExists(fallback)) return fallback;
    const p2 = await runCmd(["docker", "pull", fallback], { inherit: true });
    if (p2.code === 0) return fallback;
  }
  throw new Error(`Failed to pull sidecar image ${image}`);
}

async function collectProvenance(images: string[]) {
  const commitRes = await runCmd(["git", "rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
  }).catch(() => ({
    code: 1,
    stdout: "",
    stderr: "",
  }));
  const dirtyRes = await runCmd(["git", "status", "--porcelain"], {
    cwd: REPO_ROOT,
  }).catch(() => ({
    code: 1,
    stdout: "",
    stderr: "",
  }));
  const imageDigests: Record<string, string> = {};
  for (const img of Array.from(new Set(images))) {
    const r = await runCmd([
      "docker",
      "inspect",
      "--format",
      "{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}} {{.Id}}",
      img,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    imageDigests[img] = r.code === 0 ? r.stdout.trim() : "";
  }
  return {
    gitCommit: commitRes.code === 0 ? commitRes.stdout.trim() : "unknown",
    gitDirty: dirtyRes.code === 0 ? dirtyRes.stdout.trim().length > 0 : false,
    imageDigests,
  };
}

async function collectForensics(
  containers: Array<{ name: string; logical: string }>,
  outDir: string,
): Promise<void> {
  const exitStates: Record<string, unknown> = {};
  for (const c of containers) {
    const inspect = await runCmd([
      "docker",
      "inspect",
      "--format",
      "{{json .State}}",
      c.name,
    ]).catch(() => ({
      code: 1,
      stdout: "",
      stderr: "",
    }));
    if (inspect.code === 0 && inspect.stdout.trim()) {
      try {
        exitStates[c.logical] = {
          container: c.name,
          state: JSON.parse(inspect.stdout.trim()),
        };
      } catch {
        exitStates[c.logical] = {
          container: c.name,
          rawState: inspect.stdout.trim(),
        };
      }
    }
    const logs = await runCmd(["docker", "logs", "--tail", "500", c.name])
      .catch(() => ({
        code: 1,
        stdout: "",
        stderr: "",
      }));
    const txt = [logs.stdout, logs.stderr].filter(Boolean).join(
      "\n--- stderr ---\n",
    );
    await Deno.writeTextFile(join(outDir, `${c.logical}.tail.log`), txt).catch(
      () => {},
    );
  }
  await Deno.writeTextFile(
    join(outDir, "app-exit.json"),
    JSON.stringify(exitStates, null, 2) + "\n",
  ).catch(
    () => {},
  );
}

export function defaultWave1OutDir(
  track: Wave1Track,
  targetId: string,
  runId: string,
): string {
  return join(
    REPO_ROOT,
    "results",
    "subsystems",
    "wave1",
    track,
    targetId,
    `run-${runId}`,
  );
}

function parseAppEnvFlags(raw: unknown): Record<string, string> {
  const entries = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
  const out: Record<string, string> = {};
  for (const item of entries) {
    const s = String(item);
    const eq = s.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid --app-env '${s}'; expected KEY=VALUE`);
    }
    out[s.slice(0, eq)] = s.slice(eq + 1);
  }
  return out;
}

async function runTarget(
  targetId: string,
  opts: {
    mode: "full" | "quick";
    runId: string;
    outDirOverride?: string;
    skipBuild: boolean;
    dockerHost: string;
    extraEnv?: Record<string, string>;
  },
) {
  const target = await resolveWave1Target(targetId);
  const cpuPlan = getWave1CpuPlan();
  const dindHost = extractHostFromDockerHost(opts.dockerHost);
  const outDir = opts.outDirOverride
    ? resolve(opts.outDirOverride)
    : defaultWave1OutDir(target.track, target.id, opts.runId);
  await Deno.mkdir(outDir, { recursive: true });

  if (!opts.skipBuild) {
    if (!(await exists(target.dockerfileAbs))) {
      throw new Error(
        `Dockerfile not found for ${target.id}: ${target.dockerfileAbs}`,
      );
    }
    const b = await runCmd(
      [
        "docker",
        "build",
        "-f",
        target.dockerfileAbs,
        "-t",
        target.image,
        target.buildContextAbs,
      ],
      { inherit: true },
    );
    if (b.code !== 0) {
      throw new Error(`docker build failed for ${target.image}`);
    }
  }

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `w1-${target.id}-${stamp}`;
  const netName = `${prefix}-net`;
  const appName = `${prefix}-app`;
  const created: Array<
    { name: string; role: "app" | "sidecar"; logical: string }
  > = [];
  const sidecarImagesUsed: string[] = [];
  let sampler: { stop: () => Promise<StatSample[]> } | undefined;

  try {
    const nRes = await runCmd(["docker", "network", "create", netName]);
    if (nRes.code !== 0) {
      throw new Error(`Failed to create network ${netName}: ${nRes.stderr}`);
    }

    const contractEnv: Record<string, string> = {
      PORT: "8000",
      LOG_LEVEL: "warning",
      ...target.env,
      ...(opts.extraEnv ?? {}),
    };

    for (const sc of target.sidecars) {
      const resolvedImg = await ensureSidecarImage(sc.image);
      sidecarImagesUsed.push(resolvedImg);
      const scName = `${prefix}-${sc.name}`;
      const argsList = [
        "docker",
        "run",
        "-d",
        "--name",
        scName,
        "--network",
        netName,
        "--network-alias",
        sc.name,
        `--cpus=${cpuPlan.infraCpus}`,
        `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
      ];
      for (const p of sc.ports ?? []) argsList.push("-p", `0:${p}`);
      for (const [k, v] of Object.entries(sc.env ?? {})) {
        argsList.push("-e", `${k}=${v}`);
      }
      argsList.push(resolvedImg, ...(sc.cmd ?? []));
      const r = await runCmd(argsList);
      if (r.code !== 0) {
        throw new Error(`Failed to start sidecar ${sc.name}: ${r.stderr}`);
      }
      created.push({
        name: scName,
        role: "sidecar",
        logical: `sidecar-${sc.name}`,
      });

      if (sc.readiness?.kind === "db") {
        await waitForDb(
          scName,
          sc.readiness.dbKind,
          sc.readiness.password,
          sc.readiness.dbName,
        );
      } else if (sc.readiness?.kind === "tcp") {
        const port = await getPublishedPort(scName, sc.readiness.port);
        await waitForTcp(dindHost, port);
      }
      if (sc.envVar && sc.envValue) {
        contractEnv[sc.envVar] = sc.envValue;
      }
    }

    const envFlags: string[] = [];
    for (const [k, v] of Object.entries(contractEnv)) {
      envFlags.push("-e", `${k}=${v}`);
    }

    if (target.track === "s9" || target.migrateCmd !== null) {
      const migArgs = target.migrateCmd && target.migrateCmd.length > 0
        ? target.migrateCmd
        : target.cmd;
      const mRes = await runCmd(
        [
          "docker",
          "run",
          "--rm",
          "--network",
          netName,
          `--cpus=${cpuPlan.appCpus}`,
          `--cpuset-cpus=${cpuPlan.appCpuSet}`,
          "--memory=4g",
          "--memory-swap=4g",
          "-e",
          "WAVE1_COMMAND=migrate",
          ...envFlags,
          target.image,
          ...migArgs,
        ],
        { inherit: true },
      );
      if (mRes.code !== 0) {
        throw new Error(
          `Migration failed for ${target.id} (exit=${mRes.code})`,
        );
      }
    }

    const appRes = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      appName,
      "--network",
      netName,
      "--network-alias",
      "app",
      `--cpus=${cpuPlan.appCpus}`,
      `--cpuset-cpus=${cpuPlan.appCpuSet}`,
      "--memory=4g",
      "--memory-swap=4g",
      "--ulimit",
      "nofile=65536:65536",
      "-p",
      "0:8000",
      ...envFlags,
      target.image,
      ...target.cmd,
    ]);
    if (appRes.code !== 0) {
      throw new Error(`Failed to start ${appName}: ${appRes.stderr}`);
    }
    created.push({ name: appName, role: "app", logical: "app" });

    const appPort = await getPublishedPort(appName, 8000);
    const baseUrl = `http://${dindHost}:${appPort}`;
    await waitForHttp200(`${baseUrl}/up`);

    const provenance = await collectProvenance([
      target.image,
      ...sidecarImagesUsed,
    ]);
    const appImageInfo = await getImageSize(target.image);
    const sidecarSizes = await Promise.all(
      Array.from(new Set(sidecarImagesUsed)).map(async (img) => ({
        image: img,
        ...(await getImageSize(img)),
      })),
    );
    const sidecarsImageMB = Number(
      sidecarSizes.reduce((a, b) => a + b.mb, 0).toFixed(2),
    );
    const wholeDeploymentImageMB = Number(
      (appImageInfo.mb + sidecarsImageMB).toFixed(2),
    );

    const statsPath = join(outDir, "stats.jsonl");
    await Deno.writeTextFile(statsPath, "");
    sampler = startStatsSampler(created, statsPath);

    const isQuick = opts.mode === "quick";
    let trackResult: unknown;
    if (target.track === "s4") {
      trackResult = await runS4({
        baseUrl,
        ingestSteps: isQuick ? [100, 300] : [100, 250, 500, 1000, 2000],
        stepDurationMs: isQuick ? 1500 : 3000,
        drainZeroCount: isQuick ? 150 : 500,
        drainFiveCount: isQuick ? 100 : 300,
        killCmd: `docker -H ${opts.dockerHost} kill -s KILL ${appName}`,
        restartCmd: `docker -H ${opts.dockerHost} start ${appName}`,
        refreshBaseUrl: async () => {
          let lastErr: unknown;
          for (let attempt = 0; attempt < 20; attempt++) {
            try {
              const p = await getPublishedPort(appName, 8000);
              return `http://${dindHost}:${p}`;
            } catch (err) {
              lastErr = err;
              await sleep(150);
            }
          }
          throw lastErr instanceof Error
            ? lastErr
            : new Error(`Failed to re-resolve published port for ${appName}`);
        },
      });
    } else if (target.track === "s5") {
      trackResult = await runS5({
        baseUrl,
        cpuDurationMs: isQuick ? 1500 : 4000,
        ioTiers: isQuick ? [1, 32] : [1, 8, 32, 128],
        ioDurationMs: isQuick ? 1000 : 3000,
      });
    } else if (target.track === "s7") {
      trackResult = await runS7({
        baseUrl,
        tiers: isQuick ? [50, 200] : [100, 1000, 2500],
        messagesPerTier: isQuick ? 5 : 10,
        sampleRssMiB: () => sampleContainerRssMiB(appName),
      });
    } else {
      trackResult = await runS9({
        baseUrl,
        concurrency: isQuick ? 8 : 16,
        bulkConcurrency: isQuick ? 2 : 4,
        durationMs: isQuick ? 1500 : 5000,
      });
    }

    const samples = await sampler.stop();
    sampler = undefined;
    const statsSummary = summarizeStats(samples);

    const output = {
      target: target.id,
      track: target.track,
      stack: target.stack,
      variant: target.variant,
      mode: opts.mode,
      runId: opts.runId,
      footprint: {
        appImageMB: Number(appImageInfo.mb.toFixed(2)),
        sidecarsImageMB,
        wholeDeploymentImageMB,
        ...statsSummary,
      },
      provenance,
      result: trackResult,
    };

    await Deno.writeTextFile(
      join(outDir, "result.json"),
      JSON.stringify(output, null, 2) + "\n",
    );
    console.log(JSON.stringify(output, null, 2));
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await collectForensics(
      created.map((c) => ({ name: c.name, logical: c.logical })),
      outDir,
    ).catch(() => {});
    await removeContainers(created.map((c) => c.name)).catch(() => {});
    await removeNetwork(netName).catch(() => {});
  }
}

async function main() {
  const args = parseArgs(Deno.args, {
    string: ["target", "track", "mode", "run", "out-dir", "docker-host", "app-env"],
    boolean: ["all", "skip-build"],
    collect: ["app-env"],
  });
  const dockerHost = resolveWave1DockerHost(
    args["docker-host"] ? String(args["docker-host"]) : undefined,
  );
  Deno.env.set("DOCKER_HOST", dockerHost);

  const mode = String(args.mode ?? "full") as "full" | "quick";
  if (mode !== "full" && mode !== "quick") {
    throw new Error(`Invalid --mode=${mode}`);
  }
  const runId = String(args.run ?? "1");
  const skipBuild = Boolean(args["skip-build"]);
  const outDirOverride = args["out-dir"] ? String(args["out-dir"]) : undefined;
  const extraEnv = parseAppEnvFlags(args["app-env"]);

  const sf = await loadWave1Stacks();
  let targetsToRun: string[] = [];
  if (args.target) {
    targetsToRun = [String(args.target)];
  } else if (args.track) {
    const tr = String(args.track);
    targetsToRun = Object.values(sf.targets).filter((t) => t.track === tr).map((
      t,
    ) => t.id);
  } else if (args.all) {
    targetsToRun = Object.keys(sf.targets);
  } else {
    console.error(
      "Usage: run-wave1.ts (--target <id> | --track s4|s5|s7|s9 | --all) [--mode full|quick] [--skip-build]",
    );
    Deno.exit(2);
  }

  for (const tid of targetsToRun) {
    await runTarget(tid, {
      mode,
      runId,
      outDirOverride,
      skipBuild,
      dockerHost,
      extraEnv,
    });
  }
}

if (import.meta.main) {
  await main();
}
