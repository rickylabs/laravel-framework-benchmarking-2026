import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { exists } from "jsr:@std/fs@^1.0.14/exists";
import { join, resolve } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../../harness/apps.ts";
import {
  getImageSize,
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
  refreshPublishedUrl,
  type ResolvedSubsystemTarget,
  resolveSubsystemDockerHost,
  resolveSubsystemTarget,
  type SidecarSpec,
  startSidecarContainer,
  startStatsSampler,
  type StatSample,
  type SubsystemCpuPlan,
  summarizeStats,
  waitForHttp200,
} from "../../shared/harness-lib.ts";
import { runS3 } from "./s3-driver.ts";
import { runS6 } from "./s6-driver.ts";
import { runS10S11 } from "./s10-s11-driver.ts";

export type Wave3Track = "s3" | "s6" | "s10";

export function getWave3CpuPlan(): SubsystemCpuPlan {
  return getSubsystemCpuPlan();
}

export function resolveWave3DockerHost(flagValue?: string): string {
  return resolveSubsystemDockerHost(flagValue);
}

export function loadWave3Stacks() {
  return loadSubsystemStacks<Wave3Track>("wave3");
}

export function resolveWave3Target(id: string) {
  return resolveSubsystemTarget<Wave3Track>("wave3", id);
}

export function defaultWave3OutDir(
  track: Wave3Track,
  targetId: string,
  runId: string,
): string {
  return defaultSubsystemOutDir("wave3", track, targetId, runId);
}

async function runContainerSession<T>(opts: {
  target: ResolvedSubsystemTarget<Wave3Track>;
  sidecars: SidecarSpec[];
  extraEnv?: Record<string, string>;
  outDir: string;
  phaseLabel: string;
  dockerHost: string;
  cpuPlan: SubsystemCpuPlan;
  fn: (ctx: {
    prefix: string;
    netName: string;
    appContainers: string[];
    baseUrls: string[];
    sidecarContainers: Record<string, string>;
    getLiveStats: () => Promise<StatSample[]>;
  }) => Promise<T>;
}): Promise<{
  result: T;
  footprint: {
    appImageMB: number;
    sidecarsImageMB: number;
    wholeDeploymentImageMB: number;
    appPeakCpuPct: number;
    appPeakMemMiB: number;
    sidecarsPeakMemMiB: number;
    wholeDeploymentPeakMemMiB: number;
  };
  provenance: unknown;
}> {
  const { target, outDir, phaseLabel, dockerHost, cpuPlan } = opts;
  const dindHost = extractHostFromDockerHost(dockerHost);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `w3-${target.id}-${phaseLabel}-${stamp}`;
  const netName = `${prefix}-net`;
  const tempDir = await Deno.makeTempDir({ prefix: "w3-sidecars-" });
  const created: Array<
    { name: string; role: "app" | "sidecar"; logical: string }
  > = [];
  const sidecarImagesUsed: string[] = [];
  const sidecarContainers: Record<string, string> = {};
  let sampler: { stop: () => Promise<StatSample[]> } | undefined;

  try {
    const nRes = await runCmd(["docker", "network", "create", netName]);
    if (nRes.code !== 0) {
      throw new Error(`Failed creating network ${netName}: ${nRes.stderr}`);
    }

    const contractEnv: Record<string, string> = {
      PORT: "8000",
      LOG_LEVEL: "warning",
      ...target.env,
      ...(opts.extraEnv ?? {}),
    };

    for (const sc of opts.sidecars) {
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
      sidecarContainers[sc.name] = scName;
      created.push({
        name: scName,
        role: "sidecar",
        logical: `sidecar-${sc.name}`,
      });
      if (sc.envVar && sc.envValue) {
        contractEnv[sc.envVar] = sc.envValue;
      }
    }

    const buildEnvFlags = (extra?: Record<string, string>) => {
      const merged = { ...contractEnv, ...(extra ?? {}) };
      const flags: string[] = [];
      for (const [k, v] of Object.entries(merged)) {
        flags.push("-e", `${k}=${v}`);
      }
      return flags;
    };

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
          "WAVE3_COMMAND=migrate",
          ...buildEnvFlags(),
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

    const replicaCpuSets = ["2", "3"];
    const appContainers: string[] = [];
    const baseUrls: string[] = [];
    for (let r = 0; r < target.replicas; r++) {
      const appName = r === 0 ? `${prefix}-app` : `${prefix}-app-${r + 1}`;
      const replicaId = `replica-${r + 1}`;
      const cpuSet = replicaCpuSets[r] ?? cpuPlan.appCpuSet;
      const appRes = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        appName,
        "--network",
        netName,
        "--network-alias",
        r === 0 ? "app" : `app-${r + 1}`,
        `--cpus=${cpuPlan.appCpus}`,
        `--cpuset-cpus=${cpuSet}`,
        "--memory=4g",
        "--memory-swap=4g",
        "--ulimit",
        "nofile=65536:65536",
        "-p",
        "0:8000",
        ...buildEnvFlags({ REPLICA_ID: replicaId }),
        target.image,
        ...target.cmd,
      ]);
      if (appRes.code !== 0) {
        throw new Error(`Failed starting ${appName}: ${appRes.stderr}`);
      }
      appContainers.push(appName);
      created.push({
        name: appName,
        role: "app",
        logical: target.replicas > 1 ? replicaId : "app",
      });
      const port = await getPublishedPort(appName, 8000);
      const url = `http://${dindHost}:${port}`;
      await waitForHttp200(`${url}/up`);
      baseUrls.push(url);
    }

    const statsPath = join(
      outDir,
      phaseLabel === "main" ? "stats.jsonl" : `stats-${phaseLabel}.jsonl`,
    );
    await Deno.writeTextFile(statsPath, "");
    sampler = startStatsSampler(created, statsPath);

    let capturedSamples: StatSample[] | null = null;
    const result = await opts.fn({
      prefix,
      netName,
      appContainers,
      baseUrls,
      sidecarContainers,
      getLiveStats: async () => {
        if (sampler && !capturedSamples) {
          capturedSamples = await sampler.stop();
          sampler = undefined;
        }
        return capturedSamples ?? [];
      },
    });

    const finalSamples = capturedSamples ??
      (sampler ? await sampler.stop() : []);
    sampler = undefined;
    const statsSummary = summarizeStats(finalSamples);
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

    return {
      result,
      footprint: {
        appImageMB: Number(appImageInfo.mb.toFixed(2)),
        sidecarsImageMB,
        wholeDeploymentImageMB,
        ...statsSummary,
      },
      provenance,
    };
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await collectForensics(
      created.map((c) => ({
        name: c.name,
        logical: phaseLabel === "main"
          ? c.logical
          : `${phaseLabel}-${c.logical}`,
      })),
      outDir,
    ).catch(() => {});
    await removeContainers(created.map((c) => c.name)).catch(() => {});
    await removeNetwork(netName).catch(() => {});
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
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
  const sf = await loadWave3Stacks();
  const target = await resolveWave3Target(targetId);
  const cpuPlan = getWave3CpuPlan();
  const dindHost = extractHostFromDockerHost(opts.dockerHost);
  const outDir = opts.outDirOverride
    ? resolve(opts.outDirOverride)
    : defaultWave3OutDir(target.track, target.id, opts.runId);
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

  const isQuick = opts.mode === "quick";
  let output: Record<string, unknown>;

  if (target.track === "s3" || target.track === "s6") {
    const sess = await runContainerSession<{ passed: boolean }>({
      target,
      sidecars: target.sidecars,
      extraEnv: opts.extraEnv,
      outDir,
      phaseLabel: "main",
      dockerHost: opts.dockerHost,
      cpuPlan,
      fn: async ({ appContainers, baseUrls }): Promise<{ passed: boolean }> => {
        if (target.track === "s3") {
          const appName = appContainers[0];
          return await runS3({
            baseUrl: baseUrls[0],
            happyConcurrency: isQuick ? 8 : 16,
            happyDurationMs: isQuick ? 1500 : 4000,
            failCheckCount: isQuick ? 10 : 25,
            killCmd: `docker -H ${opts.dockerHost} kill -s KILL ${appName}`,
            restartCmd: `docker -H ${opts.dockerHost} start ${appName}`,
            refreshBaseUrl: () => refreshPublishedUrl(appName, dindHost, 8000),
          });
        }
        return await runS6({
          baseUrl: baseUrls[0],
          replica2BaseUrl: baseUrls[1],
          webhookSecret: target.env.WEBHOOK_SECRET ?? "wave3-webhook-secret",
          webhookConcurrency: isQuick ? 8 : 16,
          webhookDurationMs: isQuick ? 1500 : 3000,
          watchFiles: isQuick ? 25 : 50,
          watchMutations: isQuick ? 500 : 1000,
          cronWaitMs: isQuick ? 2000 : 3500,
        });
      },
    });
    output = {
      target: target.id,
      track: target.track,
      stack: target.stack,
      variant: target.variant,
      mode: opts.mode,
      runId: opts.runId,
      passed: sess.result.passed,
      footprint: sess.footprint,
      provenance: sess.provenance,
      result: sess.result,
    };
  } else {
    const otelPreset = sf.sidecarPresets["otel-collector"];
    if (!otelPreset) {
      throw new Error(
        "Missing otel-collector sidecarPreset in wave3/stacks.json",
      );
    }
    let offFootprint: Record<string, unknown> = {};
    let onFootprint: Record<string, unknown> = {};
    let latestProv: unknown = {};

    const s10Result = await runS10S11({
      concurrency: isQuick ? 8 : 16,
      durationMs: isQuick ? 1200 : 3000,
      runWithPhase: async (otelEnabled, fn) => {
        const sidecars = otelEnabled === 1
          ? [...target.sidecars, otelPreset]
          : [...target.sidecars];
        const sess = await runContainerSession({
          target,
          sidecars,
          extraEnv: {
            ...(opts.extraEnv ?? {}),
            ...(otelEnabled === 1
              ? {
                OTEL_ENABLED: "1",
                OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector:4318",
                OTEL_TRACES_SAMPLER: "always_on",
              }
              : { OTEL_ENABLED: "0" }),
          },
          outDir,
          phaseLabel: otelEnabled === 1 ? "otel-on" : "otel-off",
          dockerHost: opts.dockerHost,
          cpuPlan,
          fn: async ({ baseUrls, sidecarContainers, getLiveStats }) => {
            await fn({
              baseUrl: baseUrls[0],
              getAppMetrics: async () => {
                const samples = await getLiveStats();
                const s = summarizeStats(samples);
                return {
                  peakCpuPct: s.appPeakCpuPct,
                  peakMemMiB: s.appPeakMemMiB,
                };
              },
              collectTraces: otelEnabled === 1
                ? async () => {
                  const otelName = sidecarContainers["otel-collector"];
                  if (!otelName) return "";
                  const dest = join(outDir, "traces.jsonl");
                  const cp = await runCmd([
                    "docker",
                    "cp",
                    `${otelName}:/out/traces.jsonl`,
                    dest,
                  ]);
                  if (cp.code !== 0) return "";
                  return await Deno.readTextFile(dest).catch(() => "");
                }
                : undefined,
            });
          },
        });
        latestProv = sess.provenance;
        if (otelEnabled === 1) onFootprint = sess.footprint;
        else offFootprint = sess.footprint;
      },
    });

    output = {
      target: target.id,
      track: target.track,
      stack: target.stack,
      variant: target.variant,
      mode: opts.mode,
      runId: opts.runId,
      passed: s10Result.passed,
      footprint: {
        otelOff: offFootprint,
        otelOn: onFootprint,
      },
      provenance: latestProv,
      result: s10Result,
    };
  }

  await Deno.writeTextFile(
    join(outDir, "result.json"),
    JSON.stringify(output, null, 2) + "\n",
  );
  console.log(JSON.stringify(output, null, 2));
  return output;
}

async function writeWave3Summary(runId: string) {
  const sf = await loadWave3Stacks();
  const targets: Record<string, unknown> = {};
  let allPassed = true;
  let foundCount = 0;

  for (const cfg of Object.values(sf.targets)) {
    const resPath = join(
      defaultWave3OutDir(cfg.track, cfg.id, runId),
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
    wave: "wave3",
    runId,
    targetCount: foundCount,
    expectedTargets: Object.keys(sf.targets).length,
    allPassed: foundCount > 0 && allPassed,
    targets,
  };
  await Deno.mkdir(join(REPO_ROOT, "results", "subsystems", "wave3"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(REPO_ROOT, "results", "subsystems", "wave3", "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );
}

async function main() {
  const args = parseArgs(Deno.args, {
    string: ["target", "track", "mode", "run", "out-dir", "docker-host", "app-env"],
    boolean: ["all", "skip-build"],
    collect: ["app-env"],
  });
  const dockerHost = resolveWave3DockerHost(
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

  const sf = await loadWave3Stacks();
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
      "Usage: run-wave3.ts (--target <id> | --track s3|s6|s10 | --all) [--mode full|quick] [--skip-build]",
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
    await writeWave3Summary(runId);
  }
}

if (import.meta.main) {
  await main();
}
