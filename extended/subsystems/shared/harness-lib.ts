import { exists } from "jsr:@std/fs@^1.0.14/exists";
import { join, resolve } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../harness/apps.ts";
import { percentile } from "../../../harness/analyze.ts";
import {
  DEFAULT_DOCKER_HOST,
  dockerOutput,
  parseCpuPct,
  parseSizeToMiB,
  runCmd,
  waitForDb,
} from "../../../harness/docker.ts";

export interface SidecarSpec {
  name: string;
  image: string;
  cmd?: string[];
  env?: Record<string, string>;
  ports?: number[];
  envVar?: string;
  envValue?: string;
  copyFiles?: Array<{ srcRel: string; dest: string }>;
  ensureDirs?: string[];
  readiness?:
    | { kind: "tcp"; port: number }
    | {
      kind: "db";
      dbKind: "postgres" | "mysql";
      password: string;
      dbName: string;
    };
}

export interface SubsystemTargetConfig<TTrack extends string> {
  id: string;
  track: TTrack;
  stack: string;
  variant: string;
  dir: string;
  dockerfile: string;
  buildContext: string;
  image: string;
  cmd?: string[];
  migrateCmd?: string[];
  replicas?: number;
  sidecars: Array<string | SidecarSpec>;
  env?: Record<string, string>;
}

export interface SubsystemStacksFile<TTrack extends string> {
  sidecarPresets: Record<string, SidecarSpec>;
  targets: Record<string, SubsystemTargetConfig<TTrack>>;
}

export interface SubsystemManifest<TTrack extends string> {
  targets?: Record<string, Partial<SubsystemTargetConfig<TTrack>>>;
  tracks?: Partial<Record<TTrack, Partial<SubsystemTargetConfig<TTrack>>>>;
  dockerfile?: string;
  buildContext?: string;
  image?: string;
  cmd?: string[];
  migrateCmd?: string[];
  replicas?: number;
  sidecars?: Array<string | SidecarSpec>;
  env?: Record<string, string>;
}

export interface ResolvedSubsystemTarget<TTrack extends string> {
  id: string;
  track: TTrack;
  stack: string;
  variant: string;
  dirAbs: string;
  dockerfileAbs: string;
  buildContextAbs: string;
  image: string;
  cmd: string[];
  migrateCmd: string[] | null;
  replicas: number;
  sidecars: SidecarSpec[];
  env: Record<string, string>;
}

export interface SubsystemCpuPlan {
  appCpus: string;
  appCpuSet: string;
  infraCpus: string;
  infraCpuSet: string;
  browserCpus: string;
  browserCpuSet: string;
  k6Cpus: string;
  k6CpuSet: string;
}

export function getSubsystemCpuPlan(): SubsystemCpuPlan {
  return {
    appCpus: "1.0",
    appCpuSet: "2",
    infraCpus: "4.0",
    infraCpuSet: "4,5,12,13",
    browserCpus: "2.0",
    browserCpuSet: "3,11",
    k6Cpus: "2.0",
    k6CpuSet: "6,7",
  };
}

export function resolveSubsystemDockerHost(flagValue?: string): string {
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

export async function loadSubsystemStacks<TTrack extends string>(
  waveName: string,
): Promise<SubsystemStacksFile<TTrack>> {
  const path = join(
    REPO_ROOT,
    "extended",
    "subsystems",
    waveName,
    "harness",
    "stacks.json",
  );
  return JSON.parse(
    await Deno.readTextFile(path),
  ) as SubsystemStacksFile<TTrack>;
}

export async function resolveSubsystemTarget<TTrack extends string>(
  waveName: string,
  id: string,
): Promise<ResolvedSubsystemTarget<TTrack>> {
  const sf = await loadSubsystemStacks<TTrack>(waveName);
  const base = sf.targets[id];
  if (!base) {
    throw new Error(
      `Unknown ${waveName} target '${id}'. Available: ${
        Object.keys(sf.targets).join(", ")
      }`,
    );
  }

  const manifestFile = `${waveName}-manifest.json`;
  let override: Partial<SubsystemTargetConfig<TTrack>> = {};
  const candidates = [
    join(REPO_ROOT, base.dir, manifestFile),
    join(
      REPO_ROOT,
      "extended",
      "subsystems",
      waveName,
      base.stack,
      manifestFile,
    ),
  ];
  for (const cand of candidates) {
    if (await exists(cand)) {
      const m = JSON.parse(
        await Deno.readTextFile(cand),
      ) as SubsystemManifest<TTrack>;
      const tracked = m.tracks?.[base.track] ?? {};
      const targeted = m.targets?.[id] ?? {};
      override = {
        ...override,
        ...(m.dockerfile ? { dockerfile: m.dockerfile } : {}),
        ...(m.buildContext ? { buildContext: m.buildContext } : {}),
        ...(m.image ? { image: m.image } : {}),
        ...(m.cmd ? { cmd: m.cmd } : {}),
        ...(m.migrateCmd ? { migrateCmd: m.migrateCmd } : {}),
        ...(m.replicas !== undefined ? { replicas: m.replicas } : {}),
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
  const sidecars: SidecarSpec[] = rawSidecars.map((entry) => {
    if (typeof entry === "string") {
      const preset = sf.sidecarPresets[entry];
      if (!preset) {
        throw new Error(
          `Unknown ${waveName} sidecar preset '${entry}' in target '${id}'`,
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
    replicas: Math.max(1, override.replicas ?? base.replicas ?? 1),
    sidecars,
    env: { ...(base.env ?? {}), ...(override.env ?? {}) },
  };
}

export function defaultSubsystemOutDir(
  waveName: string,
  track: string,
  targetId: string,
  runId: string,
): string {
  return join(
    REPO_ROOT,
    "results",
    "subsystems",
    waveName,
    track,
    targetId,
    `run-${runId}`,
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export function summarizeLatencies(samples: number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    p50: Number((percentile(sorted, 50) ?? 0).toFixed(2)),
    p95: Number((percentile(sorted, 95) ?? 0).toFixed(2)),
    p99: Number((percentile(sorted, 99) ?? 0).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

export interface BurstResult {
  concurrency: number;
  durationMs: number;
  requests: number;
  errors: number;
  rps: number;
  latencyMs: LatencySummary;
}

export async function runHttpBurst(opts: {
  concurrency: number;
  durationMs: number;
  requestFn: (seq: number) => Promise<boolean>;
}): Promise<BurstResult> {
  const latencies: number[] = [];
  let requests = 0;
  let errors = 0;
  let seq = 0;
  const tStart = performance.now();
  const stopAt = tStart + opts.durationMs;

  const worker = async () => {
    while (performance.now() < stopAt) {
      const id = ++seq;
      const t0 = performance.now();
      let ok = false;
      try {
        ok = await opts.requestFn(id);
      } catch {
        ok = false;
      }
      const dt = performance.now() - t0;
      requests++;
      if (ok) {
        latencies.push(dt);
      } else {
        errors++;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.max(1, opts.concurrency) }, () => worker()),
  );
  const elapsedSec = Math.max(0.001, (performance.now() - tStart) / 1000);
  return {
    concurrency: opts.concurrency,
    durationMs: opts.durationMs,
    requests,
    errors,
    rps: Number(((requests - errors) / elapsedSec).toFixed(2)),
    latencyMs: summarizeLatencies(latencies),
  };
}

export interface SseConnection {
  closedPromise: Promise<void>;
  close: () => void;
  events: Array<{ seq: number; data: unknown }>;
  waitEvent: (
    predicate: (seq: number, data: unknown) => boolean,
    timeoutMs?: number,
  ) => Promise<{ seq: number; data: unknown }>;
}

export async function openSseConnection(
  url: string,
  headers: Record<string, string> = {},
): Promise<SseConnection> {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers, signal: ctrl.signal });
  if (res.status !== 200 || !res.body) {
    throw new Error(`GET SSE ${url} returned status ${res.status}`);
  }
  const reader = res.body.getReader();
  const events: Array<{ seq: number; data: unknown }> = [];
  const waiters: Array<{
    pred: (s: number, d: unknown) => boolean;
    resolve: (v: { seq: number; data: unknown }) => void;
  }> = [];

  const dispatch = (seq: number, data: unknown) => {
    events.push({ seq, data });
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(seq, data)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve({ seq, data });
      }
    }
  };

  const dec = new TextDecoder();
  const closedPromise = (async () => {
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let idNum = 0;
          const dataLines: string[] = [];
          for (const rawLine of frame.split("\n")) {
            const line = rawLine.replace(/\r$/, "");
            if (line.startsWith(":") || line === "") continue;
            if (line.startsWith("id:")) {
              idNum = Number.parseInt(line.slice(3).trim(), 10) || 0;
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join("\n");
            let parsed: unknown = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // keep string
            }
            const parsedSeq = typeof parsed === "object" && parsed !== null &&
                typeof (parsed as { seq?: unknown }).seq === "number"
              ? (parsed as { seq: number }).seq
              : idNum;
            dispatch(parsedSeq || idNum, parsed);
          }
        }
      }
    } catch {
      // aborted or closed
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  return {
    closedPromise,
    events,
    close: () => {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // ignore
      }
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    },
    waitEvent: (pred, timeoutMs = 5000) => {
      const existing = events.find((e) => pred(e.seq, e.data));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const entry = { pred, resolve };
        waiters.push(entry);
        setTimeout(() => {
          const pos = waiters.indexOf(entry);
          if (pos !== -1) {
            waiters.splice(pos, 1);
            reject(new Error(`Timed out waiting for SSE event at ${url}`));
          }
        }, timeoutMs);
      });
    },
  };
}

export async function getPublishedPort(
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

export async function refreshPublishedUrl(
  container: string,
  dindHost: string,
  containerPort = 8000,
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const p = await getPublishedPort(container, containerPort);
      return `http://${dindHost}:${p}`;
    } catch (err) {
      lastErr = err;
      await sleep(150);
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`Failed to re-resolve published port for ${container}`);
}

export async function waitForTcp(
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

export async function waitForHttp200(
  url: string,
  timeoutMs = 45_000,
): Promise<void> {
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

export async function startSidecarContainer(opts: {
  spec: SidecarSpec;
  containerName: string;
  netName: string;
  cpuPlan: SubsystemCpuPlan;
  dindHost: string;
  tempDir: string;
}): Promise<string> {
  const { spec, containerName, netName, cpuPlan, dindHost, tempDir } = opts;
  const imgExists = await runCmd(["docker", "image", "inspect", spec.image]);
  if (imgExists.code !== 0) {
    const pull = await runCmd(["docker", "pull", spec.image], {
      inherit: true,
    });
    if (pull.code !== 0) {
      throw new Error(`Failed to pull sidecar image ${spec.image}`);
    }
  }

  const hasFileOps = Boolean(spec.copyFiles?.length || spec.ensureDirs?.length);
  const createCmd = [
    "docker",
    hasFileOps ? "create" : "run",
    ...(hasFileOps ? [] : ["-d"]),
    "--name",
    containerName,
    "--network",
    netName,
    "--network-alias",
    spec.name,
    `--cpus=${cpuPlan.infraCpus}`,
    `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
    "--memory=4g",
    "--memory-swap=4g",
    "--ulimit",
    "nofile=65536:65536",
  ];
  for (const p of spec.ports ?? []) createCmd.push("-p", `0:${p}`);
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    createCmd.push("-e", `${k}=${v}`);
  }
  createCmd.push(spec.image, ...(spec.cmd ?? []));

  const res = await runCmd(createCmd);
  if (res.code !== 0) {
    throw new Error(`Failed creating sidecar ${spec.name}: ${res.stderr}`);
  }

  if (hasFileOps) {
    for (const d of spec.ensureDirs ?? []) {
      const localDir = join(
        tempDir,
        `dir-${spec.name}-${d.replace(/[^a-zA-Z0-9]/g, "_")}`,
      );
      await Deno.mkdir(localDir, { recursive: true });
      await Deno.chmod(localDir, 0o777);
      const cp = await runCmd([
        "docker",
        "cp",
        localDir,
        `${containerName}:${d}`,
      ]);
      if (cp.code !== 0) {
        throw new Error(`Failed copying dir ${d} to ${containerName}`);
      }
    }
    for (const f of spec.copyFiles ?? []) {
      const srcAbs = resolve(REPO_ROOT, f.srcRel);
      const cp = await runCmd([
        "docker",
        "cp",
        srcAbs,
        `${containerName}:${f.dest}`,
      ]);
      if (cp.code !== 0) {
        throw new Error(`Failed copying ${f.srcRel} to ${containerName}`);
      }
    }
    const st = await runCmd(["docker", "start", containerName]);
    if (st.code !== 0) {
      throw new Error(`Failed starting sidecar ${containerName}: ${st.stderr}`);
    }
  }

  if (spec.readiness?.kind === "db") {
    await waitForDb(
      containerName,
      spec.readiness.dbKind,
      spec.readiness.password,
      spec.readiness.dbName,
    );
  } else if (spec.readiness?.kind === "tcp") {
    const port = await getPublishedPort(containerName, spec.readiness.port);
    await waitForTcp(dindHost, port);
  }

  return spec.image;
}

export interface StatSample {
  ts: string;
  container: string;
  role: "app" | "sidecar";
  logical: string;
  cpuPct: number;
  memMiB: number;
  pids: number;
}

export function startStatsSampler(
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

export function summarizeStats(samples: StatSample[]) {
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

export async function collectProvenance(images: string[]) {
  const commitRes = await runCmd(["git", "rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
  }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const dirtyRes = await runCmd(["git", "status", "--porcelain"], {
    cwd: REPO_ROOT,
  }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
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

export async function collectForensics(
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
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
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
      .catch(() => ({ code: 1, stdout: "", stderr: "" }));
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
  ).catch(() => {});
}
