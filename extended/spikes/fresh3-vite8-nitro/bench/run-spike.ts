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
  collectProvenance,
  extractHostFromDockerHost,
  getPublishedPort,
  getSubsystemCpuPlan,
  resolveSubsystemDockerHost,
  runHttpBurst,
  sleep,
  startStatsSampler,
  type StatSample,
  summarizeLatencies,
  summarizeStats,
  waitForHttp200,
} from "../../../subsystems/shared/harness-lib.ts";
import { runS1 } from "../../../subsystems/wave2/harness/s1-driver.ts";

const LIGHTHOUSE_RUNNER_IMAGE = "chirper-wave2-lighthouse:latest";
const SPIKE_ROOT = resolve(REPO_ROOT, "extended/spikes/fresh3-vite8-nitro");
const RESULTS_ROOT = resolve(REPO_ROOT, "results/spikes/fresh3-vite8-nitro");

interface SpikeTargetSpec {
  id: string;
  label: string;
  stack: string;
  variant: string;
  runtime: "deno-2.9.8" | "node-24.20";
  image: string;
  dirAbs: string;
  dockerfileAbs: string;
  measureBffZeroHop?: boolean;
}

const TARGETS: SpikeTargetSpec[] = [
  {
    id: "fresh3-deno-s1",
    label: "Fresh 3 + Vite 8 + Nitro v3 (Deno 2.9.8)",
    stack: "fresh3",
    variant: "deno-2.9.8",
    runtime: "deno-2.9.8",
    image: "spike-fresh3-deno-s1:latest",
    dirAbs: join(SPIKE_ROOT, "fresh3-s1"),
    dockerfileAbs: join(SPIKE_ROOT, "fresh3-s1/Dockerfile.deno"),
  },
  {
    id: "fresh3-node-s1",
    label: "Fresh 3 + Vite 8 + Nitro v3 (Node 24.20)",
    stack: "fresh3",
    variant: "node-24.20",
    runtime: "node-24.20",
    image: "spike-fresh3-node-s1:latest",
    dirAbs: join(SPIKE_ROOT, "fresh3-s1"),
    dockerfileAbs: join(SPIKE_ROOT, "fresh3-s1/Dockerfile.node"),
  },
  {
    id: "nitro-preact-deno-s1",
    label: "Nitro v3 + Vite 8 + Preact 11 Unified (Deno 2.9.8)",
    stack: "nitro-preact",
    variant: "deno-2.9.8",
    runtime: "deno-2.9.8",
    image: "spike-fresh3-nitro-preact-deno-s1:latest",
    dirAbs: join(SPIKE_ROOT, "nitro-preact-s1"),
    dockerfileAbs: join(SPIKE_ROOT, "nitro-preact-s1/Dockerfile.deno"),
    measureBffZeroHop: true,
  },
  {
    id: "nitro-preact-node-s1",
    label: "Nitro v3 + Vite 8 + Preact 11 Unified (Node 24.20)",
    stack: "nitro-preact",
    variant: "node-24.20",
    runtime: "node-24.20",
    image: "spike-fresh3-nitro-preact-node-s1:latest",
    dirAbs: join(SPIKE_ROOT, "nitro-preact-s1"),
    dockerfileAbs: join(SPIKE_ROOT, "nitro-preact-s1/Dockerfile.node"),
    measureBffZeroHop: true,
  },
];

async function cleanupAllSpikeResources() {
  const psRes = await runCmd([
    "docker",
    "ps",
    "-aq",
    "--filter",
    "name=spike-fresh3-",
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const cids = psRes.stdout.trim().split(/\s+/).filter(Boolean);
  if (cids.length > 0) {
    await runCmd(["docker", "rm", "-f", ...cids]).catch(() => {});
  }
  const netRes = await runCmd([
    "docker",
    "network",
    "ls",
    "--filter",
    "name=spike-fresh3-",
    "-q",
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const nids = netRes.stdout.trim().split(/\s+/).filter(Boolean);
  for (const nid of nids) {
    await removeNetwork(nid).catch(() => {});
  }
}

async function runLighthouseAuditContainer(opts: {
  prefix: string;
  netName: string;
  cpuPlan: ReturnType<typeof getSubsystemCpuPlan>;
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

async function measureColdStart(opts: {
  prefix: string;
  netName: string;
  dindHost: string;
  image: string;
  cpuPlan: ReturnType<typeof getSubsystemCpuPlan>;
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
        "-e",
        "PORT=8000",
        "-e",
        "HOST=0.0.0.0",
        opts.image,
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

async function sampleIdleMemMiB(containerName: string): Promise<number> {
  const res = await runCmd([
    "docker",
    "stats",
    "--no-stream",
    "--format",
    "{{.MemUsage}}",
    containerName,
  ]);
  if (res.code !== 0) return 0;
  const first = res.stdout.trim().split("/")[0].trim();
  const match = first.match(/^([0-9.]+)\s*([a-zA-Z]+)$/);
  if (!match) return 0;
  const n = Number.parseFloat(match[1]);
  switch (match[2]) {
    case "B":
      return Number((n / (1024 * 1024)).toFixed(2));
    case "KiB":
      return Number((n / 1024).toFixed(2));
    case "MiB":
      return Number(n.toFixed(2));
    case "GiB":
      return Number((n * 1024).toFixed(2));
    default:
      return Number(n.toFixed(2));
  }
}

async function runTarget(
  target: SpikeTargetSpec,
  dindHost: string,
  runs: number,
) {
  const cpuPlan = getSubsystemCpuPlan();
  const outDir = join(RESULTS_ROOT, target.id);
  await Deno.mkdir(outDir, { recursive: true });

  if (!(await imageExists(target.image))) {
    throw new Error(`Image ${target.image} not built`);
  }

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `spike-fresh3-${target.id}-${stamp}`;
  const netName = `${prefix}-net`;
  const appName = `${prefix}-app`;
  const created: Array<{ name: string; role: "app" | "sidecar"; logical: string }> = [];
  let sampler: { stop: () => Promise<StatSample[]> } | undefined;

  try {
    const nRes = await runCmd(["docker", "network", "create", netName]);
    if (nRes.code !== 0) {
      throw new Error(`Failed creating network ${netName}: ${nRes.stderr}`);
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
      "-e",
      "PORT=8000",
      "-e",
      "HOST=0.0.0.0",
      target.image,
    ]);
    if (appRes.code !== 0) {
      throw new Error(`Failed starting ${appName}: ${appRes.stderr}`);
    }
    created.push({ name: appName, role: "app", logical: "app" });

    const port = await getPublishedPort(appName, 8000);
    const baseUrl = `http://${dindHost}:${port}`;
    await waitForHttp200(`${baseUrl}/up`);
    await sleep(300);
    const idleMemMiB = await sampleIdleMemMiB(appName);

    const appImageInfo = await getImageSize(target.image);
    const provenance = await collectProvenance([target.image]);

    const statsPath = join(outDir, "stats.jsonl");
    await Deno.writeTextFile(statsPath, "");
    sampler = startStatsSampler(created, statsPath);

    const s1Result = await runS1({
      baseUrl,
      ssrConcurrency: 16,
      ssrDurationMs: 4000,
      deferDelayMs: 150,
      runLighthouseAudit: () =>
        runLighthouseAuditContainer({
          prefix,
          netName,
          cpuPlan,
          runs,
          sseTrials: runs,
          outDir,
        }),
      measureColdStart: () =>
        measureColdStart({
          prefix,
          netName,
          dindHost,
          image: target.image,
          cpuPlan,
          trials: runs,
        }),
    });

    let bffComparison: Record<string, unknown> | undefined;
    if (target.measureBffZeroHop) {
      const inProcessBurst = await runHttpBurst({
        concurrency: 16,
        durationMs: 3000,
        requestFn: async () => {
          const r = await fetch(`${baseUrl}/api/bff-in-process?authorId=1`);
          await r.arrayBuffer();
          return r.status === 200;
        },
      });
      const httpBurst = await runHttpBurst({
        concurrency: 16,
        durationMs: 3000,
        requestFn: async () => {
          const r = await fetch(`${baseUrl}/api/bff-http?authorId=1`);
          await r.arrayBuffer();
          return r.status === 200;
        },
      });
      bffComparison = {
        inProcess3Hop: inProcessBurst,
        httpLoopback3Hop: httpBurst,
        speedupRatio: Number(
          (inProcessBurst.rps / Math.max(0.01, httpBurst.rps)).toFixed(2),
        ),
      };
    }

    const samples = await sampler.stop();
    sampler = undefined;
    const statsSummary = summarizeStats(samples);

    const output = {
      target: target.id,
      label: target.label,
      track: "s1",
      stack: target.stack,
      variant: target.variant,
      runtime: target.runtime,
      passed: s1Result.passed,
      footprint: {
        appImageMB: Number(appImageInfo.mb.toFixed(2)),
        idleMemMiB,
        ...statsSummary,
      },
      provenance,
      result: s1Result,
      ...(bffComparison ? { epic823BffComparison: bffComparison } : {}),
    };

    await Deno.writeTextFile(
      join(outDir, "result.json"),
      JSON.stringify(output, null, 2) + "\n",
    );
    return output;
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    await removeContainers([
      ...created.map((c) => c.name),
      `${prefix}-lighthouse`,
    ]).catch(() => {});
    await removeNetwork(netName).catch(() => {});
  }
}

async function measureBuildTimingsInContainer(dindHost: string) {
  const cpuPlan = getSubsystemCpuPlan();
  const netscriptWebDir = resolve(
    REPO_ROOT,
    "extended/subsystems/wave2/netscript",
  );
  const f3Dir = join(SPIKE_ROOT, "fresh3-s1");
  const npDir = join(SPIKE_ROOT, "nitro-preact-s1");

  const results: Record<string, unknown> = {};

  async function timeInContainer(
    name: string,
    image: string,
    copyDirs: Array<{ src: string; dest: string }>,
    prepCmd: string,
    buildCmd: string,
  ) {
    const cname = `spike-fresh3-build-${name}-${Date.now()}`;
    try {
      const cr = await runCmd([
        "docker",
        "create",
        "--name",
        cname,
        `--cpus=${cpuPlan.appCpus}`,
        `--cpuset-cpus=${cpuPlan.appCpuSet}`,
        "--memory=4g",
        "--memory-swap=4g",
        image,
        "sleep",
        "300",
      ]);
      if (cr.code !== 0) throw new Error(`create failed: ${cr.stderr}`);
      const st = await runCmd(["docker", "start", cname]);
      if (st.code !== 0) throw new Error(`start failed: ${st.stderr}`);

      await runCmd(["docker", "exec", cname, "mkdir", "-p", "/work", "/work/apps"]);
      for (const c of copyDirs) {
        const cp = await runCmd(["docker", "cp", c.src, `${cname}:${c.dest}`]);
        if (cp.code !== 0) throw new Error(`cp failed: ${cp.stderr}`);
      }
      const pRes = await runCmd(["docker", "exec", cname, "sh", "-lc", prepCmd]);
      if (pRes.code !== 0) {
        throw new Error(`prep failed (${name}): ${pRes.stderr}\n${pRes.stdout}`);
      }
      const trials: number[] = [];
      for (let i = 0; i < 3; i++) {
        const cleanCmd =
          "rm -rf /work/.output /work/.fresh /work/node_modules/.nitro /work/apps/netscript-web/_fresh";
        await runCmd(["docker", "exec", cname, "sh", "-lc", cleanCmd]);
        const t0 = performance.now();
        const bRes = await runCmd([
          "docker",
          "exec",
          cname,
          "sh",
          "-lc",
          buildCmd,
        ]);
        const dt = Number((performance.now() - t0).toFixed(2));
        if (bRes.code !== 0) {
          throw new Error(`build failed (${name}): ${bRes.stderr}\n${bRes.stdout}`);
        }
        trials.push(dt);
      }
      const sum = summarizeLatencies(trials);
      return { trialsMs: trials, p50Ms: sum.p50, minMs: trials.reduce((a, b) => Math.min(a, b)), maxMs: sum.max };
    } finally {
      await removeContainers([cname]).catch(() => {});
    }
  }

  // 1. Fresh 2 + Vite 7 baseline (Deno 2.9.8)
  results["fresh2-vite7-deno"] = await timeInContainer(
    "f2-v7-deno",
    "denoland/deno:2.9.8",
    [
      { src: join(netscriptWebDir, "deno.json"), dest: "/work/deno.json" },
      { src: join(netscriptWebDir, "contracts"), dest: "/work/contracts" },
      { src: join(netscriptWebDir, "plugins"), dest: "/work/plugins" },
      { src: join(netscriptWebDir, "apps/netscript-web"), dest: "/work/apps/netscript-web" },
    ],
    `cd /work && deno eval --no-config 'const c = JSON.parse(Deno.readTextFileSync("deno.json")); c.workspace = ["./apps/netscript-web", "./contracts", "./plugins"]; Deno.writeTextFileSync("deno.json", JSON.stringify(c, null, 2));' && cd /work/apps/netscript-web && deno run --no-lock -A --allow-scripts=npm:lmdb,npm:@tailwindcss/oxide,npm:esbuild,npm:rollup,npm:protobufjs npm:vite build`,
    "cd /work/apps/netscript-web && NODE_ENV=production deno run --no-lock -A npm:vite build",
  );

  // 2. Fresh 3 + Vite 8 + Rolldown (Deno 2.9.8)
  results["fresh3-vite8-deno"] = await timeInContainer(
    "f3-v8-deno",
    "denoland/deno:2.9.8",
    [
      { src: join(f3Dir, "package.json"), dest: "/work/package.json" },
      { src: join(f3Dir, "deno.json"), dest: "/work/deno.json" },
      { src: join(f3Dir, "tsconfig.json"), dest: "/work/tsconfig.json" },
      { src: join(f3Dir, "vite.config.ts"), dest: "/work/vite.config.ts" },
      { src: join(f3Dir, "entry.server.ts"), dest: "/work/entry.server.ts" },
      { src: join(f3Dir, "assets"), dest: "/work/assets" },
      { src: join(f3Dir, "components"), dest: "/work/components" },
      { src: join(f3Dir, "islands"), dest: "/work/islands" },
      { src: join(f3Dir, "lib"), dest: "/work/lib" },
      { src: join(f3Dir, "routes"), dest: "/work/routes" },
    ],
    "cd /work && deno install --minimum-dependency-age=0 --allow-scripts=npm:@tailwindcss/oxide,npm:rolldown,npm:esbuild",
    "cd /work && NODE_ENV=production NITRO_PRESET=deno deno run -A node_modules/.bin/vite build",
  );

  // 3. Fresh 3 + Vite 8 + Rolldown (Node 24.20)
  results["fresh3-vite8-node"] = await timeInContainer(
    "f3-v8-node",
    "node:24-slim",
    [
      { src: join(f3Dir, "package.json"), dest: "/work/package.json" },
      { src: join(f3Dir, "tsconfig.json"), dest: "/work/tsconfig.json" },
      { src: join(f3Dir, "vite.config.ts"), dest: "/work/vite.config.ts" },
      { src: join(f3Dir, "entry.server.ts"), dest: "/work/entry.server.ts" },
      { src: join(f3Dir, "assets"), dest: "/work/assets" },
      { src: join(f3Dir, "components"), dest: "/work/components" },
      { src: join(f3Dir, "islands"), dest: "/work/islands" },
      { src: join(f3Dir, "lib"), dest: "/work/lib" },
      { src: join(f3Dir, "routes"), dest: "/work/routes" },
    ],
    "cd /work && NODE_ENV=development npm install --no-audit --no-fund",
    "cd /work && NODE_ENV=production NITRO_PRESET=node-server ./node_modules/.bin/vite build",
  );

  // 4. Raw Nitro v3 + Vite 8 + Preact 11 (Deno 2.9.8)
  results["nitro-preact-vite8-deno"] = await timeInContainer(
    "np-v8-deno",
    "denoland/deno:2.9.8",
    [
      { src: join(npDir, "package.json"), dest: "/work/package.json" },
      { src: join(npDir, "deno.json"), dest: "/work/deno.json" },
      { src: join(npDir, "tsconfig.json"), dest: "/work/tsconfig.json" },
      { src: join(npDir, "vite.config.ts"), dest: "/work/vite.config.ts" },
      { src: join(npDir, "assets"), dest: "/work/assets" },
      { src: join(npDir, "components"), dest: "/work/components" },
      { src: join(npDir, "lib"), dest: "/work/lib" },
      { src: join(npDir, "src"), dest: "/work/src" },
      { src: join(npDir, "server"), dest: "/work/server" },
    ],
    "cd /work && deno install --minimum-dependency-age=0 --allow-scripts=npm:@tailwindcss/oxide,npm:rolldown,npm:esbuild",
    "cd /work && NODE_ENV=production NITRO_PRESET=deno deno run -A node_modules/.bin/vite build",
  );

  // 5. Raw Nitro v3 + Vite 8 + Preact 11 (Node 24.20)
  results["nitro-preact-vite8-node"] = await timeInContainer(
    "np-v8-node",
    "node:24-slim",
    [
      { src: join(npDir, "package.json"), dest: "/work/package.json" },
      { src: join(npDir, "tsconfig.json"), dest: "/work/tsconfig.json" },
      { src: join(npDir, "vite.config.ts"), dest: "/work/vite.config.ts" },
      { src: join(npDir, "assets"), dest: "/work/assets" },
      { src: join(npDir, "components"), dest: "/work/components" },
      { src: join(npDir, "lib"), dest: "/work/lib" },
      { src: join(npDir, "src"), dest: "/work/src" },
      { src: join(npDir, "server"), dest: "/work/server" },
    ],
    "cd /work && NODE_ENV=development npm install --no-audit --no-fund",
    "cd /work && NODE_ENV=production NITRO_PRESET=node-server ./node_modules/.bin/vite build",
  );

  void dindHost;
  return results;
}

async function measureBffOnly(target: SpikeTargetSpec, dindHost: string) {
  const cpuPlan = getSubsystemCpuPlan();
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `spike-fresh3-bff-${target.id}-${stamp}`;
  const netName = `${prefix}-net`;
  const appName = `${prefix}-app`;
  try {
    await runCmd(["docker", "network", "create", netName]);
    const appRes = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      appName,
      "--network",
      netName,
      `--cpus=${cpuPlan.appCpus}`,
      `--cpuset-cpus=${cpuPlan.appCpuSet}`,
      "--memory=4g",
      "--memory-swap=4g",
      "--ulimit",
      "nofile=65536:65536",
      "-p",
      "0:8000",
      "-e",
      "PORT=8000",
      "-e",
      "HOST=0.0.0.0",
      target.image,
    ]);
    if (appRes.code !== 0) throw new Error(appRes.stderr);
    const port = await getPublishedPort(appName, 8000);
    const baseUrl = `http://${dindHost}:${port}`;
    await waitForHttp200(`${baseUrl}/up`);
    const inProcess3Hop = await runHttpBurst({
      concurrency: 16,
      durationMs: 3000,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/api/bff-in-process?authorId=1`);
        await r.arrayBuffer();
        return r.status === 200;
      },
    });
    const httpLoopback3Hop = await runHttpBurst({
      concurrency: 16,
      durationMs: 3000,
      requestFn: async () => {
        const r = await fetch(`${baseUrl}/api/bff-http?authorId=1`);
        await r.arrayBuffer();
        return r.status === 200;
      },
    });
    return {
      inProcess3Hop,
      httpLoopback3Hop,
      speedupRatio: Number(
        (inProcess3Hop.rps / Math.max(0.01, httpLoopback3Hop.rps)).toFixed(2),
      ),
    };
  } finally {
    await removeContainers([appName]).catch(() => {});
    await removeNetwork(netName).catch(() => {});
  }
}

async function main() {
  const bffOnly = Deno.args.includes("--bff-only");
  const dockerHost = resolveSubsystemDockerHost();
  Deno.env.set("DOCKER_HOST", dockerHost);
  const dindHost = extractHostFromDockerHost(dockerHost);

  if (!(await imageExists(LIGHTHOUSE_RUNNER_IMAGE))) {
    throw new Error(`Missing cached Lighthouse image ${LIGHTHOUSE_RUNNER_IMAGE}`);
  }

  await Deno.mkdir(RESULTS_ROOT, { recursive: true });
  await cleanupAllSpikeResources();

  try {
    if (bffOnly) {
      const summaryPath = join(RESULTS_ROOT, "summary.json");
      const summary = JSON.parse(await Deno.readTextFile(summaryPath));
      for (const t of TARGETS.filter((x) => x.measureBffZeroHop)) {
        console.error(`[spike] Measuring BFF 3-hop in-process vs HTTP loopback for ${t.id}...`);
        const bff = await measureBffOnly(t, dindHost);
        summary.targets[t.id].epic823BffComparison = bff;
        const tOut = join(RESULTS_ROOT, t.id, "result.json");
        const tres = JSON.parse(await Deno.readTextFile(tOut));
        tres.epic823BffComparison = bff;
        await Deno.writeTextFile(tOut, JSON.stringify(tres, null, 2) + "\n");
      }
      await Deno.writeTextFile(summaryPath, JSON.stringify(summary, null, 2) + "\n");
      console.log(JSON.stringify({
        "nitro-preact-deno-s1": summary.targets["nitro-preact-deno-s1"].epic823BffComparison,
        "nitro-preact-node-s1": summary.targets["nitro-preact-node-s1"].epic823BffComparison,
      }, null, 2));
      return;
    }
    console.error("[spike] Measuring clean Vite 7 vs Vite 8 build performance (1 vCPU pinned)...");
    const buildBenchmarks = await measureBuildTimingsInContainer(dindHost);

    const targets: Record<string, unknown> = {};
    for (const t of TARGETS) {
      console.error(`[spike] Running S1 + Lighthouse benchmark for ${t.id}...`);
      const res = await runTarget(t, dindHost, 5);
      targets[t.id] = res;
      console.error(`[spike] Completed ${t.id}: passed=${res.passed}`);
    }

    const summary = {
      spike: "fresh3-vite8-nitro",
      timestamp: new Date().toISOString(),
      versions: {
        fresh: "@frsh/fresh@3.0.0-alpha.202610031718",
        vite: "vite@8.4.1",
        nitro: "nitro@3.0.261103-rc",
        preact: "preact@11.2.0",
        signals: "@preact/signals@2.11.4",
        deno: "2.9.8",
        node: "24.20.0",
        lighthouseImage: LIGHTHOUSE_RUNNER_IMAGE,
      },
      buildBenchmarks,
      targets,
    };

    await Deno.writeTextFile(
      join(RESULTS_ROOT, "summary.json"),
      JSON.stringify(summary, null, 2) + "\n",
    );
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await cleanupAllSpikeResources();
  }
}

if (import.meta.main) {
  await main();
}
