import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { exists } from "jsr:@std/fs@^1.0.14/exists";
import { join, resolve } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../../harness/apps.ts";
import {
  getImageSize,
  imageExists,
  removeContainers,
  removeNetwork,
  runCmd,
} from "../../../../harness/docker.ts";
import {
  collectForensics,
  collectProvenance,
  defaultSubsystemOutDir,
  extractHostFromDockerHost,
  getPublishedPort,
  getSubsystemCpuPlan,
  loadSubsystemStacks,
  resolveSubsystemDockerHost,
  resolveSubsystemTarget,
  startSidecarContainer,
  startStatsSampler,
  type StatSample,
  type SubsystemCpuPlan,
  summarizeLatencies,
  summarizeStats,
  waitForHttp200,
} from "../../shared/harness-lib.ts";
import { runS1 } from "./s1-driver.ts";
import { runS2 } from "./s2-driver.ts";
import { runS8 } from "./s8-driver.ts";

export type Wave2Track = "s1" | "s2" | "s8";

export const LIGHTHOUSE_RUNNER_IMAGE = "chirper-wave2-lighthouse:latest";

export function getWave2CpuPlan(): SubsystemCpuPlan {
  return getSubsystemCpuPlan();
}

export function resolveWave2DockerHost(flagValue?: string): string {
  return resolveSubsystemDockerHost(flagValue);
}

export function loadWave2Stacks() {
  return loadSubsystemStacks<Wave2Track>("wave2");
}

export function resolveWave2Target(id: string) {
  return resolveSubsystemTarget<Wave2Track>("wave2", id);
}

export function defaultWave2OutDir(
  track: Wave2Track,
  targetId: string,
  runId: string,
): string {
  return defaultSubsystemOutDir("wave2", track, targetId, runId);
}

async function ensureLighthouseRunner(skipBuild: boolean): Promise<void> {
  if (skipBuild) {
    if (!(await imageExists(LIGHTHOUSE_RUNNER_IMAGE))) {
      throw new Error(
        `Missing ${LIGHTHOUSE_RUNNER_IMAGE}. Build it before running --skip-build.`,
      );
    }
    return;
  }
  const dir = join(
    REPO_ROOT,
    "extended",
    "subsystems",
    "wave2",
    "harness",
    "lighthouse-runner",
  );
  const res = await runCmd(
    [
      "docker",
      "build",
      "-f",
      join(dir, "Dockerfile"),
      "-t",
      LIGHTHOUSE_RUNNER_IMAGE,
      dir,
    ],
    { inherit: true },
  );
  if (res.code !== 0) {
    throw new Error(`docker build failed for ${LIGHTHOUSE_RUNNER_IMAGE}`);
  }
}

async function runLighthouseAuditContainer(opts: {
  prefix: string;
  netName: string;
  cpuPlan: SubsystemCpuPlan;
  runs: number;
  sseTrials: number;
  outDir: string;
}): Promise<unknown> {
  const lhName = `${opts.prefix}-lighthouse`;
  const lhOutLocal = join(opts.outDir, "lighthouse");
  await Deno.mkdir(lhOutLocal, { recursive: true });
  try {
    const runRes = await runCmd([
      "docker",
      "run",
      "--name",
      lhName,
      "--network",
      opts.netName,
      `--cpus=${opts.cpuPlan.browserCpus}`,
      `--cpuset-cpus=${opts.cpuPlan.browserCpuSet}`,
      "--memory=2g",
      "--memory-swap=2g",
      "--shm-size=1g",
      LIGHTHOUSE_RUNNER_IMAGE,
      "/app/run-audit.mjs",
      "--url",
      "http://s1-app:8000",
      "--runs",
      String(opts.runs),
      "--sse-trials",
      String(opts.sseTrials),
      "--out",
      "/out/audit.json",
      "--screenshot-dir",
      "/out/screenshots",
    ]);
    if (runRes.code !== 0) {
      throw new Error(
        `Lighthouse runner failed (exit=${runRes.code}): ${runRes.stderr}\n${runRes.stdout}`,
      );
    }
    const cp = await runCmd([
      "docker",
      "cp",
      `${lhName}:/out/.`,
      lhOutLocal,
    ]);
    if (cp.code !== 0) {
      throw new Error(`Failed copying Lighthouse artifacts: ${cp.stderr}`);
    }
    const auditRaw = await Deno.readTextFile(join(lhOutLocal, "audit.json"));
    return JSON.parse(auditRaw);
  } finally {
    await removeContainers([lhName]).catch(() => {});
  }
}

async function measureS1ColdStart(opts: {
  prefix: string;
  netName: string;
  dindHost: string;
  image: string;
  cmd: string[];
  envFlags: string[];
  cpuPlan: SubsystemCpuPlan;
  trials: number;
}) {
  const rawMs: number[] = [];
  for (let i = 0; i < opts.trials; i++) {
    const csName = `${opts.prefix}-cs-${i}`;
    try {
      const t0 = performance.now();
      const startRes = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        csName,
        "--network",
        opts.netName,
        `--cpus=${opts.cpuPlan.appCpus}`,
        `--cpuset-cpus=${opts.cpuPlan.appCpuSet}`,
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
        "-p",
        "0:8000",
        ...opts.envFlags,
        opts.image,
        ...opts.cmd,
      ]);
      if (startRes.code !== 0) {
        throw new Error(`Cold-start docker run failed: ${startRes.stderr}`);
      }
      const port = await getPublishedPort(csName, 8000);
      await waitForHttp200(`http://${opts.dindHost}:${port}/`, 45_000);
      rawMs.push(Number((performance.now() - t0).toFixed(2)));
    } finally {
      await removeContainers([csName]).catch(() => {});
    }
  }
  const summary = summarizeLatencies(rawMs);
  return {
    trials: opts.trials,
    p50Ms: summary.p50,
    p95Ms: summary.p95,
    minMs: Number(Math.min(...rawMs).toFixed(2)),
    maxMs: summary.max,
    rawMs,
  };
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
  const target = await resolveWave2Target(targetId);
  const cpuPlan = getWave2CpuPlan();
  const dindHost = extractHostFromDockerHost(opts.dockerHost);
  const outDir = opts.outDirOverride
    ? resolve(opts.outDirOverride)
    : defaultWave2OutDir(target.track, target.id, opts.runId);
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
  if (target.track === "s1") {
    await ensureLighthouseRunner(opts.skipBuild);
  }

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `w2-${target.id}-${stamp}`;
  const netName = `${prefix}-net`;
  const appName = `${prefix}-app`;
  const tempDir = await Deno.makeTempDir({ prefix: "w2-sidecars-" });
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
      const scName = `${prefix}-${sc.name}`;
      const img = await startSidecarContainer({
        spec: sc,
        containerName: scName,
        netName,
        cpuPlan,
        dindHost,
        tempDir,
      });
      sidecarImagesUsed.push(img);
      created.push({
        name: scName,
        role: "sidecar",
        logical: `sidecar-${sc.name}`,
      });
      if (sc.envVar && sc.envValue) {
        contractEnv[sc.envVar] = sc.envValue;
      }
    }

    const envFlags: string[] = [];
    for (const [k, v] of Object.entries(contractEnv)) {
      envFlags.push("-e", `${k}=${v}`);
    }

    if (target.migrateCmd !== null) {
      const migArgs = target.migrateCmd.length > 0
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
          "WAVE2_COMMAND=migrate",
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
      "--network-alias",
      "s1-app",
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
    let trackResult: { passed: boolean };
    if (target.track === "s1") {
      trackResult = await runS1({
        baseUrl,
        ssrConcurrency: isQuick ? 8 : 16,
        ssrDurationMs: isQuick ? 1500 : 4000,
        deferDelayMs: 150,
        runLighthouseAudit: () =>
          runLighthouseAuditContainer({
            prefix,
            netName,
            cpuPlan,
            runs: isQuick ? 2 : 5,
            sseTrials: isQuick ? 2 : 5,
            outDir,
          }),
        measureColdStart: () =>
          measureS1ColdStart({
            prefix,
            netName,
            dindHost,
            image: target.image,
            cmd: target.cmd,
            envFlags,
            cpuPlan,
            trials: isQuick ? 2 : 5,
          }),
      });
    } else if (target.track === "s2") {
      trackResult = await runS2({
        baseUrl,
        concurrency: isQuick ? 8 : 16,
        durationMs: isQuick ? 1500 : 4000,
      });
    } else {
      trackResult = await runS8({
        baseUrl,
        concurrency: isQuick ? 8 : 16,
        durationMs: isQuick ? 1500 : 3000,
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
      passed: trackResult.passed,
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
    return output;
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await collectForensics(
      created.map((c) => ({ name: c.name, logical: c.logical })),
      outDir,
    ).catch(() => {});
    await removeContainers(created.map((c) => c.name)).catch(() => {});
    await removeNetwork(netName).catch(() => {});
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
}

async function writeWave2Summary(runId: string) {
  const sf = await loadWave2Stacks();
  const targets: Record<string, unknown> = {};
  let allPassed = true;
  let foundCount = 0;

  for (const cfg of Object.values(sf.targets)) {
    const resPath = join(
      defaultWave2OutDir(cfg.track, cfg.id, runId),
      "result.json",
    );
    if (await exists(resPath)) {
      const parsed = JSON.parse(await Deno.readTextFile(resPath));
      targets[cfg.id] = parsed;
      foundCount++;
      if (!parsed.passed) allPassed = false;
    }
  }
  const summary = {
    wave: "wave2",
    runId,
    targetCount: foundCount,
    expectedTargets: Object.keys(sf.targets).length,
    allPassed: foundCount > 0 && allPassed,
    targets,
  };
  await Deno.mkdir(join(REPO_ROOT, "results", "subsystems", "wave2"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(REPO_ROOT, "results", "subsystems", "wave2", "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );
}

async function main() {
  const args = parseArgs(Deno.args, {
    string: ["target", "track", "mode", "run", "out-dir", "docker-host", "app-env"],
    boolean: ["all", "skip-build"],
    collect: ["app-env"],
  });
  const dockerHost = resolveWave2DockerHost(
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

  const sf = await loadWave2Stacks();
  let targetsToRun: string[] = [];
  if (args.target) {
    targetsToRun = [String(args.target)];
  } else if (args.track) {
    const tr = String(args.track);
    targetsToRun = Object.values(sf.targets)
      .filter((t) => t.track === tr)
      .map((t) => t.id);
  } else if (args.all) {
    targetsToRun = Object.keys(sf.targets);
  } else {
    console.error(
      "Usage: run-wave2.ts (--target <id> | --track s1|s2|s8 | --all) [--mode full|quick] [--skip-build]",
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
  if (!outDirOverride) {
    await writeWave2Summary(runId);
  }
}

if (import.meta.main) {
  await main();
}
