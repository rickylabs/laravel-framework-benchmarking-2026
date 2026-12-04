import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { exists } from "jsr:@std/fs@^1.0.14/exists";
import { join, resolve } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../harness/apps.ts";
import { percentile } from "../../../harness/analyze.ts";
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
  verifySeedData,
  waitForDb,
} from "../../../harness/docker.ts";

export type RunMode = "conformance" | "footprint" | "slo";

export interface SidecarSpec {
  name: string;
  image: string;
  cmd?: string[];
  env?: Record<string, string>;
  ports?: number[];
  envVar?: string;
  envValue?: string;
  cpus?: string;
  memory?: string;
  readiness?: { kind: "tcp"; port: number } | {
    kind: "http";
    port: number;
    path: string;
  };
}

export interface StackManifest {
  buildContext?: string;
  dockerfile?: string;
  image?: string;
  chirpsDockerfile?: string;
  chirpsImage?: string;
  bffDockerfile?: string;
  bffImage?: string;
  commands?: {
    migrate?: string[];
    migrateV2?: string[];
    serveChirps?: string[];
    serveBff?: string[];
  };
  env?: Record<string, string>;
  sidecars?: Array<string | SidecarSpec>;
}

export interface StackConfig {
  id: string;
  label: string;
  dir: string;
  manifestPath: string;
  buildContext: string;
  dockerfile: string;
  image: string;
  chirpsDockerfile?: string;
  chirpsImage?: string;
  bffDockerfile?: string;
  bffImage?: string;
  commands: {
    migrate: string[];
    migrateV2: string[];
    serveChirps: string[];
    serveBff: string[];
  };
  defaultSidecars: Array<string | SidecarSpec>;
}

export interface StacksFile {
  sidecarPresets: Record<string, SidecarSpec>;
  stacks: Record<string, StackConfig>;
}

export interface ResolvedStack {
  id: string;
  label: string;
  dirAbs: string;
  buildContextAbs: string;
  chirpsDockerfileAbs: string;
  chirpsImage: string;
  bffDockerfileAbs: string;
  bffImage: string;
  commands: {
    migrate: string[];
    migrateV2: string[];
    serveChirps: string[];
    serveBff: string[];
  };
  extraEnv: Record<string, string>;
  sidecars: SidecarSpec[];
}

export interface CpuPlan {
  vcpus: 1 | 2 | 4;
  appCpus: string;
  appCpuSet: string;
  infraCpuSet: string;
  proxyCpuSet: string;
  k6CpuSet: string;
}

export function getCpuPlan(vcpus: number): CpuPlan {
  if (vcpus !== 1 && vcpus !== 2 && vcpus !== 4) {
    throw new Error(`Invalid --vcpus=${vcpus}; expected 1, 2, or 4`);
  }
  const appCpuSet = vcpus === 1 ? "2" : vcpus === 2 ? "2,3" : "2,3,10,11";
  return {
    vcpus,
    appCpus: `${vcpus}.0`,
    appCpuSet,
    infraCpuSet: "4,5,12,13",
    proxyCpuSet: "6,14",
    k6CpuSet: "7,15",
  };
}

export function resolveDockerHost(flagValue?: string): string {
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

export async function loadStacksFile(): Promise<StacksFile> {
  const path = join(
    REPO_ROOT,
    "extended",
    "enterprise",
    "harness",
    "stacks.json",
  );
  return JSON.parse(await Deno.readTextFile(path)) as StacksFile;
}

export async function resolveStack(id: string): Promise<ResolvedStack> {
  const sf = await loadStacksFile();
  const base = sf.stacks[id];
  if (!base) {
    throw new Error(
      `Unknown stack '${id}'. Available: ${Object.keys(sf.stacks).join(", ")}`,
    );
  }

  let manifest: StackManifest = {};
  const manifestAbs = join(REPO_ROOT, base.manifestPath);
  if (await exists(manifestAbs)) {
    manifest = JSON.parse(
      await Deno.readTextFile(manifestAbs),
    ) as StackManifest;
  }

  const buildContextRel = manifest.buildContext ?? base.buildContext;
  const chirpsDfRel = manifest.chirpsDockerfile ?? manifest.dockerfile ??
    base.chirpsDockerfile ?? base.dockerfile;
  const bffDfRel = manifest.bffDockerfile ?? manifest.dockerfile ??
    base.bffDockerfile ?? base.dockerfile;
  const chirpsImage = manifest.chirpsImage ?? manifest.image ??
    base.chirpsImage ?? base.image;
  const bffImage = manifest.bffImage ?? manifest.image ?? base.bffImage ??
    base.image;

  const rawSidecars = manifest.sidecars ?? base.defaultSidecars ?? [];
  const sidecars: SidecarSpec[] = rawSidecars.map((entry) => {
    if (typeof entry === "string") {
      const preset = sf.sidecarPresets[entry];
      if (!preset) {
        throw new Error(`Unknown sidecar preset '${entry}' in stack '${id}'`);
      }
      return { ...preset };
    }
    return entry;
  });

  return {
    id: base.id,
    label: base.label,
    dirAbs: join(REPO_ROOT, base.dir),
    buildContextAbs: resolve(REPO_ROOT, buildContextRel),
    chirpsDockerfileAbs: resolve(REPO_ROOT, chirpsDfRel),
    chirpsImage,
    bffDockerfileAbs: resolve(REPO_ROOT, bffDfRel),
    bffImage,
    commands: {
      migrate: manifest.commands?.migrate ?? base.commands.migrate,
      migrateV2: manifest.commands?.migrateV2 ?? base.commands.migrateV2,
      serveChirps: manifest.commands?.serveChirps ?? base.commands.serveChirps,
      serveBff: manifest.commands?.serveBff ?? base.commands.serveBff,
    },
    extraEnv: manifest.env ?? {},
    sidecars,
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
      `No published host port for ${container}:${containerPort} -> '${out}'`,
    );
  }
  const port = Number(line.slice(idx + 1).trim());
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(
      `Invalid published port '${line}' for ${container}:${containerPort}`,
    );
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
      const conn = await Deno.connect({ hostname: host, port });
      conn.close();
      return;
    } catch {
      await sleep(200);
    }
  }
  throw new Error(`Timed out waiting for TCP ${host}:${port}`);
}

async function waitForHttp200(
  url: string,
  timeoutMs = 45_000,
): Promise<number> {
  const start = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        await res.arrayBuffer();
        if (res.status === 200) {
          return Math.round(performance.now() - start);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // retry until ready
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for HTTP 200 at ${url}`);
}

interface StatSample {
  ts: string;
  container: string;
  role: "appBff" | "sidecars" | "sharedInfra";
  logical: string;
  cpuPct: number;
  memMiB: number;
  pids: number;
}

export interface SloGateInput {
  p99Ms: number | null;
  errRate: number;
  targetRps: number;
  achievedRps: number;
  totalReqs: number;
  droppedIterations: number;
  k6PeakCpuPct: number;
  proxyPeakCpuPct: number;
  outboxPendingAfterDrain: number;
  k6ExitCode: number;
}

export interface SloGateEvaluation {
  sloPassed: boolean;
  deliveryRatio: number;
  droppedRatio: number;
  generatorSaturated: boolean;
}

export function evaluateSloPass(input: SloGateInput): SloGateEvaluation {
  const deliveryRatio = input.targetRps > 0
    ? input.achievedRps / input.targetRps
    : 0;
  const denom = input.totalReqs + input.droppedIterations;
  const droppedRatio = denom > 0 ? input.droppedIterations / denom : 0;
  const generatorSaturated = !(input.k6PeakCpuPct < 185 &&
    input.proxyPeakCpuPct < 185);
  const sloPassed = input.p99Ms !== null &&
    input.p99Ms < 100 &&
    input.errRate < 0.001 &&
    deliveryRatio >= 0.98 &&
    droppedRatio <= 0.005 &&
    !generatorSaturated &&
    input.outboxPendingAfterDrain === 0 &&
    input.k6ExitCode === 0;
  return {
    sloPassed,
    deliveryRatio: Number(deliveryRatio.toFixed(6)),
    droppedRatio: Number(droppedRatio.toFixed(6)),
    generatorSaturated,
  };
}

export interface RunProvenance {
  gitCommit: string;
  gitDirty: boolean;
  imageDigests: Record<string, string>;
}

async function collectProvenance(images: string[]): Promise<RunProvenance> {
  const commitRes = await runCmd(["git", "rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
  }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const dirtyRes = await runCmd(["git", "status", "--porcelain"], {
    cwd: REPO_ROOT,
  }).catch(() => ({ code: 1, stdout: "", stderr: "" }));

  const imageDigests: Record<string, string> = {};
  for (const img of Array.from(new Set(images))) {
    const res = await runCmd([
      "docker",
      "inspect",
      "--format",
      "{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}} {{.Id}}",
      img,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    imageDigests[img] = res.code === 0 ? res.stdout.trim() : "";
  }

  return {
    gitCommit: commitRes.code === 0 ? commitRes.stdout.trim() : "unknown",
    gitDirty: dirtyRes.code === 0 ? dirtyRes.stdout.trim().length > 0 : false,
    imageDigests,
  };
}

async function runDbPsql(dbName: string, sql: string): Promise<string> {
  const res = await runCmd([
    "docker",
    "exec",
    dbName,
    "psql",
    "-U",
    "postgres",
    "-d",
    "chirper",
    "-tAc",
    sql,
  ]);
  if (res.code !== 0) {
    throw new Error(`Outbox snapshot psql query failed: ${res.stderr}`);
  }
  return res.stdout.trim().split(/\r?\n/)[0] ?? "";
}

async function queryOutboxSnapshot(
  dbName: string,
): Promise<{ pending: number; auditLogCount: number }> {
  const regLine = await runDbPsql(
    dbName,
    `SELECT COALESCE(to_regclass('public.outbox_events')::text, '') || '|' || COALESCE(to_regclass('public.netscript_command_outbox')::text, '') || '|' || COALESCE(to_regclass('public.audit_log')::text, '');`,
  );
  const [hasOutboxEvents, hasNetscriptOutbox, hasAuditLog] = regLine.split(
    "|",
  );

  let countExpr = "-1::bigint";
  if (hasOutboxEvents) {
    countExpr =
      `(SELECT COUNT(*)::bigint FROM outbox_events WHERE status NOT IN ('processed', 'dead_letter'))`;
  } else if (hasNetscriptOutbox) {
    countExpr =
      `(SELECT COUNT(*)::bigint FROM netscript_command_outbox WHERE published_at IS NULL AND terminal_at IS NULL)`;
  }

  const auditExpr = hasAuditLog
    ? `(SELECT COUNT(*)::bigint FROM audit_log)`
    : `0::bigint`;
  const line = await runDbPsql(
    dbName,
    `SELECT (${countExpr})::text || '|' || (${auditExpr})::text;`,
  );
  const [pendStr, auditStr] = line.split("|");
  const pending = Number(pendStr);
  const auditLogCount = Number(auditStr);
  if (!Number.isFinite(pending) || !Number.isFinite(auditLogCount)) {
    throw new Error(`Invalid outbox snapshot response: '${line}'`);
  }
  return { pending, auditLogCount };
}

async function drainOutboxAfterRun(
  dbName: string,
  timeoutMs = 15_000,
): Promise<{
  outboxPendingAtEnd: number;
  outboxPendingAfterDrain: number;
  outboxDrainMs: number;
  auditLogCount: number;
}> {
  const t0 = performance.now();
  const initial = await queryOutboxSnapshot(dbName);
  let latest = initial;
  if (initial.pending > 0) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && latest.pending > 0) {
      await sleep(500);
      latest = await queryOutboxSnapshot(dbName);
    }
  }
  return {
    outboxPendingAtEnd: initial.pending,
    outboxPendingAfterDrain: latest.pending,
    outboxDrainMs: initial.pending === 0
      ? 0
      : Math.round(performance.now() - t0),
    auditLogCount: latest.auditLogCount,
  };
}

function startStatsSampler(
  getContainers: () => Array<{
    name: string;
    role: "appBff" | "sidecars" | "sharedInfra";
    logical: string;
  }>,
  outJsonlPath: string,
): { stop: () => Promise<StatSample[]> } {
  const samples: StatSample[] = [];
  let stopped = false;

  const loop = (async () => {
    while (!stopped) {
      const current = getContainers();
      const map = new Map(current.map((c) => [c.name, c]));
      const names = current.map((c) => c.name);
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
          const linesToAppend: string[] = [];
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
            linesToAppend.push(JSON.stringify(sample));
          }
          if (linesToAppend.length > 0) {
            await Deno.writeTextFile(
              outJsonlPath,
              linesToAppend.join("\n") + "\n",
              { append: true },
            );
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

function summarizeFootprintStats(samples: StatSample[]) {
  const perTsRole = new Map<
    string,
    {
      appBffCpu: number;
      appBffMem: number;
      sidecarsCpu: number;
      sidecarsMem: number;
      sharedMem: number;
    }
  >();
  const peakPerLogical: Record<
    string,
    { role: string; peakCpuPct: number; peakMemMiB: number; avgMemMiB: number }
  > = {};
  const accPerLogical = new Map<
    string,
    {
      role: string;
      peakCpu: number;
      peakMem: number;
      sumMem: number;
      n: number;
    }
  >();

  for (const s of samples) {
    let tsEntry = perTsRole.get(s.ts);
    if (!tsEntry) {
      tsEntry = {
        appBffCpu: 0,
        appBffMem: 0,
        sidecarsCpu: 0,
        sidecarsMem: 0,
        sharedMem: 0,
      };
      perTsRole.set(s.ts, tsEntry);
    }
    if (s.role === "appBff") {
      tsEntry.appBffCpu += s.cpuPct;
      tsEntry.appBffMem += s.memMiB;
    } else if (s.role === "sidecars") {
      tsEntry.sidecarsCpu += s.cpuPct;
      tsEntry.sidecarsMem += s.memMiB;
    } else {
      tsEntry.sharedMem += s.memMiB;
    }

    const cur = accPerLogical.get(s.logical) ??
      { role: s.role, peakCpu: 0, peakMem: 0, sumMem: 0, n: 0 };
    cur.peakCpu = Math.max(cur.peakCpu, s.cpuPct);
    cur.peakMem = Math.max(cur.peakMem, s.memMiB);
    cur.sumMem += s.memMiB;
    cur.n++;
    accPerLogical.set(s.logical, cur);
  }

  for (const [logical, v] of accPerLogical.entries()) {
    peakPerLogical[logical] = {
      role: v.role,
      peakCpuPct: Number(v.peakCpu.toFixed(2)),
      peakMemMiB: Number(v.peakMem.toFixed(2)),
      avgMemMiB: Number((v.sumMem / Math.max(1, v.n)).toFixed(2)),
    };
  }

  let appBffPeakCpuPct = 0;
  let appBffPeakMemMiB = 0;
  let sidecarsPeakCpuPct = 0;
  let sidecarsPeakMemMiB = 0;
  let wholeDeploymentPeakMemMiB = 0;
  let sharedInfraPeakMemMiB = 0;

  for (const v of perTsRole.values()) {
    appBffPeakCpuPct = Math.max(appBffPeakCpuPct, v.appBffCpu);
    appBffPeakMemMiB = Math.max(appBffPeakMemMiB, v.appBffMem);
    sidecarsPeakCpuPct = Math.max(sidecarsPeakCpuPct, v.sidecarsCpu);
    sidecarsPeakMemMiB = Math.max(sidecarsPeakMemMiB, v.sidecarsMem);
    wholeDeploymentPeakMemMiB = Math.max(
      wholeDeploymentPeakMemMiB,
      v.appBffMem + v.sidecarsMem,
    );
    sharedInfraPeakMemMiB = Math.max(sharedInfraPeakMemMiB, v.sharedMem);
  }

  return {
    appBffPeakCpuPct: Number(appBffPeakCpuPct.toFixed(2)),
    appBffPeakMemMiB: Number(appBffPeakMemMiB.toFixed(2)),
    sidecarsPeakCpuPct: Number(sidecarsPeakCpuPct.toFixed(2)),
    sidecarsPeakMemMiB: Number(sidecarsPeakMemMiB.toFixed(2)),
    wholeDeploymentPeakMemMiB: Number(wholeDeploymentPeakMemMiB.toFixed(2)),
    sharedInfraPeakMemMiB: Number(sharedInfraPeakMemMiB.toFixed(2)),
    perContainer: peakPerLogical,
  };
}

async function ensureSharedImages(): Promise<void> {
  if (!(await imageExists("chirper-enterprise-proxy:latest"))) {
    const dockerDir = join(REPO_ROOT, "extended", "enterprise", "docker");
    const res = await runCmd(
      [
        "docker",
        "build",
        "-f",
        join(dockerDir, "Dockerfile.proxy"),
        "-t",
        "chirper-enterprise-proxy:latest",
        dockerDir,
      ],
      { inherit: true },
    );
    if (res.code !== 0) {
      throw new Error("Failed to build chirper-enterprise-proxy:latest");
    }
  }
}

async function ensureStackImages(
  stack: ResolvedStack,
  skipBuild: boolean,
): Promise<void> {
  if (skipBuild) return;
  if (!(await exists(stack.chirpsDockerfileAbs))) {
    throw new Error(`Stack Dockerfile not found: ${stack.chirpsDockerfileAbs}`);
  }
  const b1 = await runCmd(
    [
      "docker",
      "build",
      "-f",
      stack.chirpsDockerfileAbs,
      "-t",
      stack.chirpsImage,
      stack.buildContextAbs,
    ],
    { inherit: true },
  );
  if (b1.code !== 0) {
    throw new Error(
      `Failed to build ${stack.chirpsImage} from ${stack.chirpsDockerfileAbs}`,
    );
  }
  if (
    stack.bffImage !== stack.chirpsImage ||
    stack.bffDockerfileAbs !== stack.chirpsDockerfileAbs
  ) {
    if (!(await exists(stack.bffDockerfileAbs))) {
      throw new Error(
        `Stack BFF Dockerfile not found: ${stack.bffDockerfileAbs}`,
      );
    }
    const b2 = await runCmd(
      [
        "docker",
        "build",
        "-f",
        stack.bffDockerfileAbs,
        "-t",
        stack.bffImage,
        stack.buildContextAbs,
      ],
      { inherit: true },
    );
    if (b2.code !== 0) {
      throw new Error(
        `Failed to build ${stack.bffImage} from ${stack.bffDockerfileAbs}`,
      );
    }
  }
}

async function collectForensics(
  containers: Array<{ name: string; logical: string }>,
  otelContainer: string,
  outDir: string,
): Promise<void> {
  const exitStates: Record<string, unknown> = {};
  for (const c of containers) {
    const inspectRes = await runCmd([
      "docker",
      "inspect",
      "--format",
      "{{json .State}}",
      c.name,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (inspectRes.code === 0 && inspectRes.stdout.trim()) {
      try {
        exitStates[c.logical] = {
          container: c.name,
          state: JSON.parse(inspectRes.stdout.trim()),
        };
      } catch {
        exitStates[c.logical] = {
          container: c.name,
          rawState: inspectRes.stdout.trim(),
        };
      }
    }
    const logsRes = await runCmd(["docker", "logs", "--tail", "500", c.name])
      .catch(() => ({
        code: 1,
        stdout: "",
        stderr: "",
      }));
    const combined = [logsRes.stdout, logsRes.stderr].filter((s) =>
      s.length > 0
    ).join("\n--- stderr ---\n");
    await Deno.writeTextFile(join(outDir, `${c.logical}.tail.log`), combined)
      .catch(() => {});
  }
  await Deno.writeTextFile(
    join(outDir, "app-exit.json"),
    JSON.stringify(exitStates, null, 2) + "\n",
  ).catch(() => {});

  // Copy traces.jsonl from otel-collector if present
  await runCmd([
    "docker",
    "cp",
    `${otelContainer}:/out/traces.jsonl`,
    join(outDir, "traces.jsonl"),
  ]).catch(() => {});
}

function buildContractEnv(
  stack: ResolvedStack,
  quotaMax: number,
  quotaWindowSeconds: number,
  serviceName: "chirps-service" | "feed-bff",
  replicaId?: string,
): string[] {
  const envMap: Record<string, string> = {
    PORT: "8000",
    DATABASE_URL: "postgres://postgres:postgres@db:5432/chirper",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector:4318",
    SERVICE_NAME: serviceName,
    READER_TOKEN: "tok-reader",
    WRITER_TOKEN: "tok-writer",
    WRITER2_TOKEN: "tok-writer-2",
    ADMIN_TOKEN: "tok-admin",
    QUOTA_MAX_REQUESTS: String(quotaMax),
    QUOTA_WINDOW_SECONDS: String(quotaWindowSeconds),
    LOG_LEVEL: "warning",
    ...stack.extraEnv,
  };
  if (serviceName === "feed-bff") {
    envMap["CHIRPS_SERVICE_URL"] = "http://proxy:8001";
  }
  if (replicaId) {
    envMap["REPLICA_ID"] = replicaId;
  }
  for (const sc of stack.sidecars) {
    if (sc.envVar && sc.envValue) {
      envMap[sc.envVar] = sc.envValue;
    }
  }
  const flags: string[] = [];
  for (const [k, v] of Object.entries(envMap)) {
    flags.push("-e", `${k}=${v}`);
  }
  return flags;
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

async function main() {
  const args = parseArgs(Deno.args, {
    string: [
      "stack",
      "mode",
      "vcpus",
      "rps",
      "duration",
      "run",
      "out-dir",
      "quota-max",
      "quota-window",
      "cold-start-trials",
      "docker-host",
      "app-env",
    ],
    boolean: ["skip-build"],
    collect: ["app-env"],
  });

  const stackId = String(args.stack ?? "");
  if (!stackId) {
    console.error(
      "Usage: run-enterprise.ts --stack <netscript|encore|laravel-rust> --mode <conformance|footprint|slo> [options]",
    );
    Deno.exit(2);
  }

  const mode = String(args.mode ?? "conformance") as RunMode;
  if (mode !== "conformance" && mode !== "footprint" && mode !== "slo") {
    console.error(
      `Invalid --mode=${mode}; expected conformance, footprint, or slo`,
    );
    Deno.exit(2);
  }

  const vcpus = Number(args.vcpus ?? "1");
  const cpuPlan = getCpuPlan(vcpus);
  const rps = Math.max(1, Number(args.rps ?? "100"));
  const duration = String(args.duration ?? (mode === "slo" ? "10m" : "30s"));
  const runId = String(args.run ?? "1");
  const quotaMax = Math.max(
    1,
    Number(args["quota-max"] ?? (mode === "conformance" ? "10" : "1000000")),
  );
  const quotaWindow = Math.max(
    1,
    Number(args["quota-window"] ?? (mode === "conformance" ? "15" : "60")),
  );
  const coldStartTrials = Math.max(1, Number(args["cold-start-trials"] ?? "5"));
  const skipBuild = Boolean(args["skip-build"]);

  const dockerHost = resolveDockerHost(
    args["docker-host"] ? String(args["docker-host"]) : undefined,
  );
  Deno.env.set("DOCKER_HOST", dockerHost);
  const dindHostname = extractHostFromDockerHost(dockerHost);

  const baseStack = await resolveStack(stackId);
  const stack: ResolvedStack = {
    ...baseStack,
    extraEnv: {
      ...baseStack.extraEnv,
      ...parseAppEnvFlags(args["app-env"]),
    },
  };
  const outDir = args["out-dir"] ? resolve(String(args["out-dir"])) : join(
    REPO_ROOT,
    "extended",
    "enterprise",
    "results",
    stack.id,
    mode,
    `vcpus-${cpuPlan.vcpus}`,
    `run-${runId}`,
  );
  await Deno.mkdir(outDir, { recursive: true });

  await ensureSharedImages();
  await ensureStackImages(stack, skipBuild);

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `ent-${stack.id}-${mode}-${stamp}`;
  const netName = `${prefix}-net`;
  const dbName = `${prefix}-db`;
  const otelName = `${prefix}-otel`;
  const proxyName = `${prefix}-proxy`;
  const chirps1Name = `${prefix}-chirps-1`;
  const chirps2Name = `${prefix}-chirps-2`;
  const bffName = `${prefix}-feed-bff`;
  const k6Name = `${prefix}-k6`;

  const createdContainers: Array<
    {
      name: string;
      logical: string;
      role: "appBff" | "sidecars" | "sharedInfra";
    }
  > = [];
  let sampler: { stop: () => Promise<StatSample[]> } | undefined;
  let tempStagingDir = "";

  try {
    tempStagingDir = await Deno.makeTempDir();

    const netRes = await runCmd(["docker", "network", "create", netName]);
    if (netRes.code !== 0) {
      throw new Error(`Failed to create network ${netName}: ${netRes.stderr}`);
    }

    // 1. Start PostgreSQL 18 (shared infra on 4,5,12,13)
    const dbRes = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      dbName,
      "--network",
      netName,
      "--network-alias",
      "db",
      "--cpus=4.0",
      `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
      "--memory=4g",
      "--memory-swap=4g",
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_PASSWORD=postgres",
      "-e",
      "POSTGRES_DB=chirper",
      "postgres:18",
      "-c",
      "max_connections=250",
    ]);
    if (dbRes.code !== 0) {
      throw new Error(`Failed to start PG18: ${dbRes.stderr}`);
    }
    createdContainers.push({
      name: dbName,
      logical: "db",
      role: "sharedInfra",
    });

    // 2. Start OTel Collector (shared infra on 4,5,12,13, config + /out staged without host mounts)
    const otelOutDir = join(tempStagingDir, "out");
    await Deno.mkdir(otelOutDir, { recursive: true });
    await Deno.chmod(otelOutDir, 0o777);
    const otelCreate = await runCmd([
      "docker",
      "create",
      "--name",
      otelName,
      "--network",
      netName,
      "--network-alias",
      "otel-collector",
      "--cpus=1.0",
      `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
      "--memory=512m",
      "--memory-swap=512m",
      "--user",
      "0:0",
      "otel/opentelemetry-collector-contrib:latest",
      "--config=/etc/otelcol-contrib/config.yaml",
    ]);
    if (otelCreate.code !== 0) {
      throw new Error(`Failed to create OTel collector: ${otelCreate.stderr}`);
    }
    createdContainers.push({
      name: otelName,
      logical: "otel-collector",
      role: "sharedInfra",
    });

    const otelYaml = join(
      REPO_ROOT,
      "extended",
      "enterprise",
      "docker",
      "otel-collector.yaml",
    );
    if (
      (await runCmd([
        "docker",
        "cp",
        otelYaml,
        `${otelName}:/etc/otelcol-contrib/config.yaml`,
      ])).code !== 0
    ) {
      throw new Error("Failed to copy otel-collector.yaml");
    }
    if (
      (await runCmd(["docker", "cp", otelOutDir, `${otelName}:/out`])).code !==
        0
    ) {
      throw new Error("Failed to copy /out dir into otel-collector");
    }
    if ((await runCmd(["docker", "start", otelName])).code !== 0) {
      throw new Error("Failed to start otel-collector");
    }

    // 3. Wait for PG18 readiness (2 consecutive TCP probes)
    await waitForDb(dbName, "postgres", "postgres", "chirper");

    // 4. Start stack sidecars (if any, on 4,5,12,13)
    const sidecarContainers: Array<
      { spec: SidecarSpec; container: string; port?: number }
    > = [];
    for (const sc of stack.sidecars) {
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
        `--cpus=${sc.cpus ?? "1.0"}`,
        `--cpuset-cpus=${cpuPlan.infraCpuSet}`,
        `--memory=${sc.memory ?? "1g"}`,
        `--memory-swap=${sc.memory ?? "1g"}`,
      ];
      for (const p of sc.ports ?? []) {
        argsList.push("-p", `0:${p}`);
      }
      for (const [k, v] of Object.entries(sc.env ?? {})) {
        argsList.push("-e", `${k}=${v}`);
      }
      argsList.push(sc.image, ...(sc.cmd ?? []));
      const scRes = await runCmd(argsList);
      if (scRes.code !== 0) {
        throw new Error(`Failed to start sidecar ${sc.name}: ${scRes.stderr}`);
      }
      createdContainers.push({
        name: scName,
        logical: `sidecar-${sc.name}`,
        role: "sidecars",
      });

      let mappedPort: number | undefined;
      if (sc.readiness) {
        mappedPort = await getPublishedPort(scName, sc.readiness.port);
        if (sc.readiness.kind === "tcp") {
          await waitForTcp(dindHostname, mappedPort);
        } else {
          await waitForHttp200(
            `http://${dindHostname}:${mappedPort}${sc.readiness.path}`,
          );
        }
      }
      sidecarContainers.push({ spec: sc, container: scName, port: mappedPort });
    }

    // 5. Run v1 migration + seed verification
    const migEnv = buildContractEnv(
      stack,
      quotaMax,
      quotaWindow,
      "chirps-service",
    );
    const migRes = await runCmd(
      [
        "docker",
        "run",
        "--rm",
        "--network",
        netName,
        `--cpus=${cpuPlan.appCpus}`,
        `--cpuset-cpus=${cpuPlan.appCpuSet}`,
        "--memory=2g",
        "--memory-swap=2g",
        ...migEnv,
        stack.chirpsImage,
        ...stack.commands.migrate,
      ],
      { inherit: true },
    );
    if (migRes.code !== 0) {
      throw new Error(`Stack migrate failed with exit code ${migRes.code}`);
    }
    const seedCounts = await verifySeedData(
      dbName,
      "postgres",
      "postgres",
      "chirper",
      "authors",
      "chirps",
    );
    if (seedCounts.authors < 10 || seedCounts.chirps < 200) {
      throw new Error(
        `Seed verification failed: authors=${seedCounts.authors}, chirps=${seedCounts.chirps}`,
      );
    }

    // 6. Start Nginx edge proxy (on 6,14 inside 6,7,14,15 with nofile=65536)
    const proxyRes = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      proxyName,
      "--network",
      netName,
      "--network-alias",
      "proxy",
      "--cpus=2.0",
      `--cpuset-cpus=${cpuPlan.proxyCpuSet}`,
      "--memory=1g",
      "--memory-swap=1g",
      "--ulimit",
      "nofile=65536:65536",
      "-p",
      "0:8080",
      "-e",
      "CHIRPS_1_UPSTREAM=chirps-1:8000",
      "-e",
      "CHIRPS_2_UPSTREAM=chirps-2:8000",
      "-e",
      "FEED_BFF_UPSTREAM=feed-bff:8000",
      "chirper-enterprise-proxy:latest",
    ]);
    if (proxyRes.code !== 0) {
      throw new Error(`Failed to start proxy: ${proxyRes.stderr}`);
    }
    createdContainers.push({
      name: proxyName,
      logical: "proxy",
      role: "sharedInfra",
    });
    const proxyPort = await getPublishedPort(proxyName, 8080);

    // Helper to launch chirps-1, chirps-2, feed-bff
    const startAppContainers = async () => {
      const c1Env = buildContractEnv(
        stack,
        quotaMax,
        quotaWindow,
        "chirps-service",
        "chirps-1",
      );
      const c2Env = buildContractEnv(
        stack,
        quotaMax,
        quotaWindow,
        "chirps-service",
        "chirps-2",
      );
      const bffEnv = buildContractEnv(stack, quotaMax, quotaWindow, "feed-bff");

      const launchOne = async (
        name: string,
        alias: string,
        logical: string,
        image: string,
        envFlags: string[],
        cmd: string[],
      ) => {
        const res = await runCmd([
          "docker",
          "run",
          "-d",
          "--name",
          name,
          "--network",
          netName,
          "--network-alias",
          alias,
          `--cpus=${cpuPlan.appCpus}`,
          `--cpuset-cpus=${cpuPlan.appCpuSet}`,
          "--memory=2g",
          "--memory-swap=2g",
          "--ulimit",
          "nofile=65536:65536",
          "-p",
          "0:8000",
          ...envFlags,
          image,
          ...cmd,
        ]);
        if (res.code !== 0) {
          throw new Error(`Failed to start ${name}: ${res.stderr}`);
        }
        createdContainers.push({ name, logical, role: "appBff" });
        return await getPublishedPort(name, 8000);
      };

      const [p1, p2, pb] = await Promise.all([
        launchOne(
          chirps1Name,
          "chirps-1",
          "chirps-1",
          stack.chirpsImage,
          c1Env,
          stack.commands.serveChirps,
        ),
        launchOne(
          chirps2Name,
          "chirps-2",
          "chirps-2",
          stack.chirpsImage,
          c2Env,
          stack.commands.serveChirps,
        ),
        launchOne(
          bffName,
          "feed-bff",
          "feed-bff",
          stack.bffImage,
          bffEnv,
          stack.commands.serveBff,
        ),
      ]);

      await Promise.all([
        waitForHttp200(`http://${dindHostname}:${p1}/up`),
        waitForHttp200(`http://${dindHostname}:${p2}/up`),
        waitForHttp200(`http://${dindHostname}:${pb}/up`),
      ]);
      // Ensure edge proxy routes cleanly to both /up and /api/v1/feed
      await Promise.all([
        waitForHttp200(`http://${dindHostname}:${proxyPort}/up`),
        waitForHttp200(
          `http://${dindHostname}:${proxyPort}/api/v1/feed?page=1`,
        ),
      ]);
      return { p1, p2, pb };
    };

    await startAppContainers();

    // Start 1s stats sampler (live getter picks up k6Name once created)
    const statsJsonl = join(outDir, "stats.jsonl");
    await Deno.writeTextFile(statsJsonl, "");
    sampler = startStatsSampler(
      () =>
        createdContainers.map((c) => ({
          name: c.name,
          role: c.role,
          logical: c.logical,
        })),
      statsJsonl,
    );

    // Measure Whole-Deployment image sizes (deduplicated per group)
    const appImagesUnique = Array.from(
      new Set([stack.chirpsImage, stack.bffImage]),
    );
    const sidecarImagesUnique = Array.from(
      new Set(stack.sidecars.map((s) => s.image)),
    );
    const sharedImagesUnique = [
      "postgres:18",
      "chirper-enterprise-proxy:latest",
      "otel/opentelemetry-collector-contrib:latest",
      ...(mode === "slo" ? ["chirper-k6:latest"] : []),
    ];
    const provenance = await collectProvenance([
      ...appImagesUnique,
      ...sidecarImagesUnique,
      ...sharedImagesUnique,
    ]);
    await Deno.writeTextFile(
      join(outDir, "run-meta.json"),
      JSON.stringify(
        {
          stack: stack.id,
          label: stack.label,
          mode,
          vcpus: cpuPlan.vcpus,
          runId,
          provenance,
        },
        null,
        2,
      ) + "\n",
    );

    const imageSizes = {
      appBff: await Promise.all(
        appImagesUnique.map(async (img) => ({
          image: img,
          ...(await getImageSize(img)),
        })),
      ),
      sidecars: await Promise.all(
        sidecarImagesUnique.map(async (img) => ({
          image: img,
          ...(await getImageSize(img)),
        })),
      ),
      sharedInfra: await Promise.all(
        sharedImagesUnique.map(async (img) => ({
          image: img,
          ...(await getImageSize(img)),
        })),
      ),
    };
    const appBffImageMB = Number(
      imageSizes.appBff.reduce((a, b) => a + b.mb, 0).toFixed(2),
    );
    const sidecarsImageMB = Number(
      imageSizes.sidecars.reduce((a, b) => a + b.mb, 0).toFixed(2),
    );
    const wholeDeploymentImageMB = Number(
      (appBffImageMB + sidecarsImageMB).toFixed(2),
    );

    if (mode === "conformance") {
      const baseUrl = `http://${dindHostname}:${proxyPort}`;
      const migV2CmdStr = [
        "docker",
        "-H",
        dockerHost,
        "run",
        "--rm",
        "--network",
        netName,
        `--cpus=${cpuPlan.appCpus}`,
        `--cpuset-cpus=${cpuPlan.appCpuSet}`,
        "--memory=2g",
        "--memory-swap=2g",
        ...migEnv,
        stack.chirpsImage,
        ...stack.commands.migrateV2,
      ].join(" ");

      const killCmdStr = `docker -H ${dockerHost} kill -s KILL ${chirps2Name}`;
      const restartCmdStr =
        `docker -H ${dockerHost} start ${chirps2Name} && sleep 2 && docker -H ${dockerHost} exec ${proxyName} nginx -s reload`;

      const suitePath = join(
        REPO_ROOT,
        "extended",
        "enterprise",
        "conformance",
        "suite.ts",
      );
      const conformanceOutPath = join(outDir, "conformance.json");
      const tracesOutPath = join(outDir, "traces.jsonl");

      const suiteRes = await runCmd(
        [
          "deno",
          "run",
          "--allow-all",
          suitePath,
          "--base-url",
          baseUrl,
          "--otel-container",
          otelName,
          "--traces-path",
          tracesOutPath,
          "--docker-host",
          dockerHost,
          "--kill-replica-cmd",
          killCmdStr,
          "--restart-replica-cmd",
          restartCmdStr,
          "--migrate-v2-cmd",
          migV2CmdStr,
          "--quota-max",
          String(quotaMax),
          "--quota-window",
          String(quotaWindow),
          "--out",
          conformanceOutPath,
        ],
        { cwd: REPO_ROOT, inherit: true },
      );

      const samples = await sampler.stop();
      sampler = undefined;
      const statsSummary = summarizeFootprintStats(samples);
      if (await exists(conformanceOutPath)) {
        try {
          const parsedConf = JSON.parse(
            await Deno.readTextFile(conformanceOutPath),
          ) as Record<string, unknown>;
          parsedConf.provenance = provenance;
          await Deno.writeTextFile(
            conformanceOutPath,
            JSON.stringify(parsedConf, null, 2) + "\n",
          );
        } catch {
          // leave existing report untouched if invalid
        }
      }
      await Deno.writeTextFile(
        join(outDir, "footprint.json"),
        JSON.stringify(
          {
            appBffImageMB,
            sidecarsImageMB,
            wholeDeploymentImageMB,
            imageSizes,
            stats: statsSummary,
            provenance,
          },
          null,
          2,
        ) + "\n",
      );

      if (suiteRes.code !== 0) {
        throw new Error(`Conformance suite failed (exit=${suiteRes.code})`);
      }
    } else if (mode === "footprint") {
      // Capture 5s idle RSS window on active stack
      await sleep(5500);
      const idleSamples = await sampler.stop();
      sampler = undefined;
      const idleSummary = summarizeFootprintStats(idleSamples);

      // Measure multi-trial stack cold-start latency (sidecars + chirps-1 + chirps-2 + feed-bff -> edge /up + /api/v1/feed 200)
      const coldTrialsMs: number[] = [];
      for (let t = 0; t < coldStartTrials; t++) {
        const stackContainersToCycle = [
          chirps1Name,
          chirps2Name,
          bffName,
          ...sidecarContainers.map((s) => s.container),
        ];
        await runCmd(["docker", "stop", "-t", "2", ...stackContainersToCycle]);
        const t0 = performance.now();
        // Start sidecars first (awaited concurrently with app containers? Sidecars start then wait TCP, then app containers start!)
        if (sidecarContainers.length > 0) {
          await Promise.all(
            sidecarContainers.map((s) =>
              runCmd(["docker", "start", s.container])
            ),
          );
          await Promise.all(
            sidecarContainers.map(async (s) => {
              if (!s.spec.readiness) return;
              const p = await getPublishedPort(
                s.container,
                s.spec.readiness.port,
              );
              if (s.spec.readiness.kind === "tcp") {
                await waitForTcp(dindHostname, p);
              } else {
                await waitForHttp200(
                  `http://${dindHostname}:${p}${s.spec.readiness.path}`,
                );
              }
            }),
          );
        }
        await Promise.all([
          runCmd(["docker", "start", chirps1Name]),
          runCmd(["docker", "start", chirps2Name]),
          runCmd(["docker", "start", bffName]),
        ]);
        const [p1, p2, pb] = await Promise.all([
          getPublishedPort(chirps1Name, 8000),
          getPublishedPort(chirps2Name, 8000),
          getPublishedPort(bffName, 8000),
        ]);
        await runCmd(["docker", "exec", proxyName, "nginx", "-s", "reload"]);
        await Promise.all([
          waitForHttp200(`http://${dindHostname}:${p1}/up`),
          waitForHttp200(`http://${dindHostname}:${p2}/up`),
          waitForHttp200(`http://${dindHostname}:${pb}/up`),
          waitForHttp200(
            `http://${dindHostname}:${proxyPort}/api/v1/feed?page=1`,
          ),
        ]);
        coldTrialsMs.push(Math.round(performance.now() - t0));
      }

      const sortedCold = [...coldTrialsMs].sort((a, b) => a - b);
      const footprintReport = {
        stack: stack.id,
        label: stack.label,
        vcpus: cpuPlan.vcpus,
        imageSizes,
        appBffImageMB,
        sidecarsImageMB,
        wholeDeploymentImageMB,
        provenance,
        idleMemoryMiB: {
          appBff: idleSummary.appBffPeakMemMiB,
          sidecars: idleSummary.sidecarsPeakMemMiB,
          wholeDeployment: idleSummary.wholeDeploymentPeakMemMiB,
          sharedInfra: idleSummary.sharedInfraPeakMemMiB,
          perContainer: idleSummary.perContainer,
        },
        coldStartMs: {
          trials: coldTrialsMs,
          min: sortedCold[0] ?? null,
          p50: percentile(sortedCold, 50),
          p95: percentile(sortedCold, 95),
          max: sortedCold[sortedCold.length - 1] ?? null,
        },
      };
      await Deno.writeTextFile(
        join(outDir, "footprint.json"),
        JSON.stringify(footprintReport, null, 2) + "\n",
      );
      console.log(JSON.stringify(footprintReport, null, 2));
    } else if (mode === "slo") {
      // Run k6 mixed workload pinned to 7,15 inside proxy+k6 (6,7,14,15)
      const sloJsPath = join(
        REPO_ROOT,
        "extended",
        "enterprise",
        "k6",
        "slo-mixed.js",
      );
      const k6Create = await runCmd([
        "docker",
        "create",
        "--name",
        k6Name,
        "--network",
        netName,
        "--cpus=2.0",
        `--cpuset-cpus=${cpuPlan.k6CpuSet}`,
        "--memory=8g",
        "--memory-swap=8g",
        "--ulimit",
        "nofile=65536:65536",
        "-e",
        "BASE_URL=http://proxy:8080",
        "-e",
        `TARGET_RPS=${rps}`,
        "-e",
        `DURATION=${duration}`,
        "-e",
        "READER_TOKEN=tok-reader",
        "-e",
        "WRITER_TOKEN=tok-writer",
        "-e",
        "WRITER2_TOKEN=tok-writer-2",
        "-e",
        `RUN_ID=${runId}-${stamp}`,
        "--entrypoint",
        "k6",
        "chirper-k6:latest",
        "run",
        "--quiet",
        "--no-color",
        "--log-output",
        "none",
        "--summary-mode",
        "full",
        "--summary-trend-stats=avg,min,med,max,p(90),p(95),p(99),p(99.9)",
        "--summary-export=/tmp/summary.json",
        "/tmp/slo-mixed.js",
      ]);
      if (k6Create.code !== 0) {
        throw new Error(`Failed to create k6 container: ${k6Create.stderr}`);
      }
      createdContainers.push({
        name: k6Name,
        logical: "k6",
        role: "sharedInfra",
      });
      if (
        (await runCmd([
          "docker",
          "cp",
          sloJsPath,
          `${k6Name}:/tmp/slo-mixed.js`,
        ])).code !== 0
      ) {
        throw new Error("Failed to copy slo-mixed.js into k6 container");
      }

      const k6VerRes = await runCmd([
        "docker",
        "run",
        "--rm",
        "--entrypoint",
        "k6",
        "chirper-k6:latest",
        "version",
      ]);
      await Deno.writeTextFile(join(outDir, "k6-version.txt"), k6VerRes.stdout);

      const startUtc = new Date().toISOString();
      await Deno.writeTextFile(join(outDir, "start-utc.txt"), startUtc + "\n");

      const k6Run = await runCmd(["docker", "start", "-a", k6Name]);
      const endUtc = new Date().toISOString();
      await Deno.writeTextFile(join(outDir, "end-utc.txt"), endUtc + "\n");
      await Deno.writeTextFile(
        join(outDir, "k6-summary.txt"),
        [k6Run.stdout, k6Run.stderr].filter(Boolean).join("\n"),
      );

      const samples = await sampler.stop();
      sampler = undefined;
      const statsSummary = summarizeFootprintStats(samples);

      const cpSummary = await runCmd([
        "docker",
        "cp",
        `${k6Name}:/tmp/summary.json`,
        join(outDir, "k6-summary.json"),
      ]);
      if (cpSummary.code !== 0) {
        throw new Error(
          `k6 failed (exit=${k6Run.code}) without producing summary.json: ${k6Run.stderr}`,
        );
      }
      if (k6Run.code !== 0 && k6Run.code !== 99) {
        throw new Error(
          `k6 exited abnormally with code ${k6Run.code}: ${k6Run.stderr}`,
        );
      }

      const k6Summary = JSON.parse(
        await Deno.readTextFile(join(outDir, "k6-summary.json")),
      ) as {
        metrics?: Record<
          string,
          Record<string, unknown> & { values?: Record<string, number> }
        >;
      };
      const metricVals = (name: string): Record<string, number> => {
        const raw = k6Summary.metrics?.[name];
        if (!raw) return {};
        if (raw.values && typeof raw.values === "object") {
          return raw.values;
        }
        return raw as unknown as Record<string, number>;
      };
      const durVals = metricVals("http_req_duration");
      const reqVals = metricVals("http_reqs");
      const dropVals = metricVals("dropped_iterations");
      const errCntVals = metricVals("unexpected_errors");
      const errRateVals = metricVals("unexpected_error_rate");
      const cacheHitVals = metricVals("cache_hits");
      const cacheMissVals = metricVals("cache_misses");

      const achievedRps = reqVals["rate"] ?? 0;
      const totalReqs = reqVals["count"] ?? 0;
      const droppedIterations = dropVals["count"] ?? 0;
      const unexpectedErrors = errCntVals["count"] ?? 0;
      const cacheHits = cacheHitVals["count"] ?? 0;
      const cacheMisses = cacheMissVals["count"] ?? 0;
      const cacheHitRatio = (cacheHits + cacheMisses) > 0
        ? Number((cacheHits / (cacheHits + cacheMisses)).toFixed(6))
        : null;

      const p99Ms = durVals["p(99)"] ?? null;
      const errRate = typeof errRateVals["value"] === "number"
        ? errRateVals["value"]
        : typeof errRateVals["rate"] === "number"
        ? errRateVals["rate"]
        : 1;

      const k6PeakCpuPct = statsSummary.perContainer["k6"]?.peakCpuPct ?? 0;
      const proxyPeakCpuPct = statsSummary.perContainer["proxy"]?.peakCpuPct ??
        0;

      // Post-SLO outbox lag & drain gate before container teardown
      const outboxDrain = await drainOutboxAfterRun(dbName, 15_000);
      const gate = evaluateSloPass({
        p99Ms,
        errRate,
        targetRps: rps,
        achievedRps,
        totalReqs,
        droppedIterations,
        k6PeakCpuPct,
        proxyPeakCpuPct,
        outboxPendingAfterDrain: outboxDrain.outboxPendingAfterDrain,
        k6ExitCode: k6Run.code,
      });

      const sloResult = {
        stack: stack.id,
        label: stack.label,
        vcpus: cpuPlan.vcpus,
        targetRps: rps,
        duration,
        runId,
        k6ExitCode: k6Run.code,
        sloPassed: gate.sloPassed,
        achievedRps,
        deliveryRatio: gate.deliveryRatio,
        totalReqs,
        droppedIterations,
        droppedRatio: gate.droppedRatio,
        unexpectedErrors,
        unexpectedErrorRate: errRate,
        cacheHits,
        cacheMisses,
        cacheHitRatio,
        k6PeakCpuPct,
        proxyPeakCpuPct,
        generatorSaturated: gate.generatorSaturated,
        outboxPendingAtEnd: outboxDrain.outboxPendingAtEnd,
        outboxPendingAfterDrain: outboxDrain.outboxPendingAfterDrain,
        outboxDrainMs: outboxDrain.outboxDrainMs,
        auditLogCount: outboxDrain.auditLogCount,
        latencyMs: {
          avg: durVals["avg"] ?? null,
          min: durVals["min"] ?? null,
          p50: durVals["med"] ?? null,
          p90: durVals["p(90)"] ?? null,
          p95: durVals["p(95)"] ?? null,
          p99: p99Ms,
          p999: durVals["p(99.9)"] ?? null,
          max: durVals["max"] ?? null,
        },
        footprint: {
          appBffImageMB,
          sidecarsImageMB,
          wholeDeploymentImageMB,
          ...statsSummary,
        },
        provenance,
      };
      await Deno.writeTextFile(
        join(outDir, "slo-result.json"),
        JSON.stringify(sloResult, null, 2) + "\n",
      );
      console.log(JSON.stringify(sloResult, null, 2));
    }
  } finally {
    if (sampler) {
      await sampler.stop().catch(() => {});
    }
    await collectForensics(
      createdContainers.map((c) => ({ name: c.name, logical: c.logical })),
      otelName,
      outDir,
    ).catch(() => {});
    await removeContainers(createdContainers.map((c) => c.name)).catch(
      () => {},
    );
    await removeNetwork(netName).catch(() => {});
    if (tempStagingDir) {
      await Deno.remove(tempStagingDir, { recursive: true }).catch(() => {});
    }
  }
}

if (import.meta.main) {
  await main();
}
