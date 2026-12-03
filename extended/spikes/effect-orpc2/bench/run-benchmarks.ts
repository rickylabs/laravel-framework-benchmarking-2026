import { join } from 'jsr:@std/path@^1.0.8';
import {
  getImageSize,
  removeContainers,
  removeNetwork,
  runCmd,
} from '/home/agent/projects/laravel-framework-benchmarking-2026/harness/docker.ts';
import {
  extractHostFromDockerHost,
  getPublishedPort,
  getSubsystemCpuPlan,
  loadSubsystemStacks,
  resolveSubsystemDockerHost,
  type SidecarSpec,
  startSidecarContainer,
  startStatsSampler,
  type StatSample,
  type SubsystemCpuPlan,
  summarizeStats,
  waitForHttp200,
} from '/home/agent/projects/laravel-framework-benchmarking-2026/extended/subsystems/shared/harness-lib.ts';
import { runS8 } from '/home/agent/projects/laravel-framework-benchmarking-2026/extended/subsystems/wave2/harness/s8-driver.ts';
import { runS2 } from '/home/agent/projects/laravel-framework-benchmarking-2026/extended/subsystems/wave2/harness/s2-driver.ts';
import { runS10S11 } from '/home/agent/projects/laravel-framework-benchmarking-2026/extended/subsystems/wave3/harness/s10-s11-driver.ts';

type StageId = 'stage-a' | 'stage-b1' | 'stage-b2';

interface StageSpec {
  readonly id: StageId;
  readonly label: string;
  readonly image: string;
  readonly hasRpc: boolean;
  readonly expectedOpenApiVersion: string;
}

const STAGES: readonly StageSpec[] = [
  {
    id: 'stage-a',
    label: 'Stage A (Effect HttpRouter + oRPC v2 + Zod)',
    image: 'spike-effect-stage-a:latest',
    hasRpc: true,
    expectedOpenApiVersion: '3.2.0',
  },
  {
    id: 'stage-b1',
    label: 'Stage B1 (@orpc/effect + Effect.Schema + Layer DI)',
    image: 'spike-effect-stage-b1:latest',
    hasRpc: true,
    expectedOpenApiVersion: '3.2.0',
  },
  {
    id: 'stage-b2',
    label: 'Stage B2 (Pure Effect HttpApi + Schema Control)',
    image: 'spike-effect-stage-b2:latest',
    hasRpc: false,
    expectedOpenApiVersion: '3.1.0',
  },
];

const RESULTS_DIR =
  '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2';

const activeContainers = new Set<string>();
const activeNetworks = new Set<string>();
const activeTempDirs = new Set<string>();

async function emergencyCleanup() {
  if (activeContainers.size > 0) {
    await removeContainers([...activeContainers]).catch(() => {});
    activeContainers.clear();
  }
  for (const net of [...activeNetworks]) {
    await removeNetwork(net).catch(() => {});
    activeNetworks.delete(net);
  }
  for (const dir of [...activeTempDirs]) {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    activeTempDirs.delete(dir);
  }
}

Deno.addSignalListener('SIGINT', async () => {
  await emergencyCleanup();
  Deno.exit(130);
});
Deno.addSignalListener('SIGTERM', async () => {
  await emergencyCleanup();
  Deno.exit(143);
});

async function runSpikeSession<T>(opts: {
  stage: StageSpec;
  track: 's8' | 's10' | 's2';
  phaseLabel: string;
  dockerHost: string;
  cpuPlan: SubsystemCpuPlan;
  env: Record<string, string>;
  sidecars: SidecarSpec[];
  outDir: string;
  fn: (ctx: {
    prefix: string;
    baseUrl: string;
    sidecarContainers: Record<string, string>;
    getLiveStats: () => Promise<StatSample[]>;
  }) => Promise<T>;
}): Promise<{
  result: T;
  footprint: ReturnType<typeof summarizeStats> & {
    appImageMB: number;
    sidecarsImageMB: number;
    wholeDeploymentImageMB: number;
  };
}> {
  const { stage, track, phaseLabel, dockerHost, cpuPlan, outDir } = opts;
  const dindHost = extractHostFromDockerHost(dockerHost);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const prefix = `spike-effect-${stage.id}-${track}-${phaseLabel}-${stamp}`;
  const netName = `${prefix}-net`;
  const appName = `${prefix}-app`;
  const tempDir = await Deno.makeTempDir({ prefix: 'spike-effect-sc-' });
  activeTempDirs.add(tempDir);

  const created: Array<{ name: string; role: 'app' | 'sidecar'; logical: string }> = [];
  const sidecarContainers: Record<string, string> = {};
  const sidecarImagesUsed: string[] = [];
  let sampler: { stop: () => Promise<StatSample[]> } | undefined;

  try {
    const netRes = await runCmd(['docker', 'network', 'create', netName]);
    if (netRes.code !== 0) {
      throw new Error(`Failed creating network ${netName}: ${netRes.stderr}`);
    }
    activeNetworks.add(netName);

    const envMap: Record<string, string> = {
      PORT: '8000',
      LOG_LEVEL: 'warning',
      SPIKE_TRACK: track,
      ...opts.env,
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
      created.push({ name: scName, role: 'sidecar', logical: `sidecar-${sc.name}` });
      activeContainers.add(scName);
      if (sc.envVar && sc.envValue) {
        envMap[sc.envVar] = sc.envValue;
      }
    }

    const envFlags: string[] = [];
    for (const [k, v] of Object.entries(envMap)) {
      envFlags.push('-e', `${k}=${v}`);
    }

    const runRes = await runCmd([
      'docker',
      'run',
      '-d',
      '--name',
      appName,
      '--network',
      netName,
      '--network-alias',
      'app',
      `--cpus=${cpuPlan.appCpus}`,
      `--cpuset-cpus=${cpuPlan.appCpuSet}`,
      '--memory=4g',
      '--memory-swap=4g',
      '--ulimit',
      'nofile=65536:65536',
      '-p',
      '0:8000',
      ...envFlags,
      stage.image,
    ]);
    if (runRes.code !== 0) {
      throw new Error(`Failed starting ${appName}: ${runRes.stderr}`);
    }
    created.push({ name: appName, role: 'app', logical: 'app' });
    activeContainers.add(appName);

    const port = await getPublishedPort(appName, 8000);
    const baseUrl = `http://${dindHost}:${port}`;
    await waitForHttp200(`${baseUrl}/up`, 30_000);

    const appImgInfo = await getImageSize(stage.image);
    const scSizes = await Promise.all(
      [...new Set(sidecarImagesUsed)].map((img) => getImageSize(img)),
    );
    const sidecarsImageMB = Number(scSizes.reduce((s, x) => s + x.mb, 0).toFixed(2));
    const appImageMB = Number(appImgInfo.mb.toFixed(2));
    const wholeDeploymentImageMB = Number((appImageMB + sidecarsImageMB).toFixed(2));

    const statsPath = join(outDir, `${stage.id}-${track}-${phaseLabel}-stats.jsonl`);
    await Deno.writeTextFile(statsPath, '');
    sampler = startStatsSampler(created, statsPath);

    let capturedSamples: StatSample[] | null = null;
    const result = await opts.fn({
      prefix,
      baseUrl,
      sidecarContainers,
      getLiveStats: async () => {
        if (sampler && !capturedSamples) {
          capturedSamples = await sampler.stop();
          sampler = undefined;
        }
        return capturedSamples ?? [];
      },
    });

    const finalSamples = capturedSamples ?? (sampler ? await sampler.stop() : []);
    sampler = undefined;
    const statsSummary = summarizeStats(finalSamples);

    return {
      result,
      footprint: {
        appImageMB,
        sidecarsImageMB,
        wholeDeploymentImageMB,
        ...statsSummary,
      },
    };
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    const names = created.map((c) => c.name);
    if (names.length > 0) {
      await removeContainers(names).catch(() => {});
      for (const n of names) activeContainers.delete(n);
    }
    await removeNetwork(netName).catch(() => {});
    activeNetworks.delete(netName);
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    activeTempDirs.delete(tempDir);
  }
}

async function verifyLiveProtocolAndOpenApi(baseUrl: string, stage: StageSpec) {
  const specRes = await fetch(`${baseUrl}/api/openapi.json`);
  const spec = (await specRes.json()) as {
    openapi?: string;
    paths?: Record<string, Record<string, Record<string, unknown>>>;
    components?: { securitySchemes?: Record<string, unknown> };
  };
  await specRes.body?.cancel().catch(() => {});
  const docsRes = await fetch(`${baseUrl}/api/docs`);
  const docsHtml = await docsRes.text();

  const out: Record<string, unknown> = {
    openapiStatus: specRes.status,
    openapiVersion: spec.openapi ?? null,
    docsStatus: docsRes.status,
    hasScalar: docsHtml.includes('Scalar.createApiReference'),
    hasProtectedAdminSecurity: Boolean(spec.paths?.['/protected/admin']?.get?.security),
    adminRolesExtension: spec.paths?.['/protected/admin']?.get?.['x-netscript-roles'] ?? null,
    securitySchemes: Object.keys(spec.components?.securitySchemes ?? {}),
  };

  if (stage.hasRpc) {
    const noProto = await fetch(`${baseUrl}/api/rpc/up`, { method: 'POST' });
    const noProtoBody = (await noProto.json()) as { json?: { code?: string; status?: number } };

    const v1Proto = await fetch(`${baseUrl}/api/rpc/up`, {
      method: 'POST',
      headers: { 'x-netscript-rpc-protocol': 'orpc-v1' },
    });
    await v1Proto.body?.cancel().catch(() => {});

    const v2Proto = await fetch(`${baseUrl}/api/rpc/up`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-netscript-rpc-protocol': 'orpc-v2',
      },
      body: JSON.stringify({ json: {} }),
    });
    const v2Body = (await v2Proto.json()) as { json?: { ok?: boolean } };

    const preflight = await fetch(`${baseUrl}/api/rpc/up`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-netscript-rpc-protocol',
      },
    });
    await preflight.body?.cancel().catch(() => {});

    const unauthRpc = await fetch(`${baseUrl}/api/rpc/protectedChirps`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-netscript-rpc-protocol': 'orpc-v2',
      },
      body: JSON.stringify({ json: {} }),
    });
    await unauthRpc.body?.cancel().catch(() => {});

    const forbiddenRpc = await fetch(`${baseUrl}/api/rpc/protectedAdmin`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer tok-reader',
        'x-netscript-rpc-protocol': 'orpc-v2',
      },
      body: JSON.stringify({ json: {} }),
    });
    await forbiddenRpc.body?.cancel().catch(() => {});

    out.rpcNoHeaderStatus = noProto.status;
    out.rpcNoHeaderVary = noProto.headers.get('vary');
    out.rpcNoHeaderCode = noProtoBody?.json?.code ?? null;
    out.rpcV1Status = v1Proto.status;
    out.rpcV2Status = v2Proto.status;
    out.rpcV2Ok = v2Body?.json?.ok ?? false;
    out.rpcOptionsStatus = preflight.status;
    out.rpcOptionsCors = preflight.headers.get('access-control-allow-origin');
    out.rpc401Status = unauthRpc.status;
    out.rpc403Status = forbiddenRpc.status;
  }

  return out;
}

async function main() {
  const dockerHost = resolveSubsystemDockerHost();
  Deno.env.set('DOCKER_HOST', dockerHost);
  const cpuPlan = getSubsystemCpuPlan();
  const wave3Stacks = await loadSubsystemStacks('wave3');
  const otelPreset = wave3Stacks.sidecarPresets['otel-collector'];
  if (!otelPreset) {
    throw new Error('Missing otel-collector sidecar preset in wave3 stacks.json');
  }

  const outDir = RESULTS_DIR;
  await Deno.mkdir(outDir, { recursive: true });
  const stageResults: Record<string, unknown> = {};

  for (const stage of STAGES) {
    console.error(`\n=== Benchmarking ${stage.label} ===`);

    // 1. Track S8
    console.error(`[${stage.id}] Running S8 (Auth & RBAC)...`);
    const s8Sess = await runSpikeSession({
      stage,
      track: 's8',
      phaseLabel: 'main',
      dockerHost,
      cpuPlan,
      env: {
        READER_TOKEN: 'tok-reader',
        WRITER_TOKEN: 'tok-writer',
        ADMIN_TOKEN: 'tok-admin',
        AUTH_SECRET: 'wave2-s8-benchmark-secret',
      },
      sidecars: [],
      outDir,
      fn: async ({ baseUrl }) => {
        const s8 = await runS8({
          baseUrl,
          concurrency: 16,
          durationMs: 3000,
        });
        const liveProtocolCheck = await verifyLiveProtocolAndOpenApi(baseUrl, stage);
        return { s8, liveProtocolCheck };
      },
    });

    // 2. Track S10 / S11
    console.error(`[${stage.id}] Running S10/S11 (Nested Validation + OTLP OFF/ON)...`);
    let s10OffFootprint: Record<string, unknown> = {};
    let s10OnFootprint: Record<string, unknown> = {};
    const s10Result = await runS10S11({
      concurrency: 16,
      durationMs: 3000,
      runWithPhase: async (otelEnabled, fn) => {
        const sess = await runSpikeSession({
          stage,
          track: 's10',
          phaseLabel: otelEnabled === 1 ? 'otel-on' : 'otel-off',
          dockerHost,
          cpuPlan,
          env: otelEnabled === 1
            ? {
              OTEL_ENABLED: '1',
              OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
              OTEL_TRACES_SAMPLER: 'always_on',
              SERVICE_NAME: `spike-${stage.id}-s10`,
            }
            : { OTEL_ENABLED: '0' },
          sidecars: otelEnabled === 1 ? [otelPreset] : [],
          outDir,
          fn: async ({ baseUrl, sidecarContainers, getLiveStats }) => {
            await fn({
              baseUrl,
              getAppMetrics: async () => {
                const samples = await getLiveStats();
                const s = summarizeStats(samples);
                return { peakCpuPct: s.appPeakCpuPct, peakMemMiB: s.appPeakMemMiB };
              },
              collectTraces: otelEnabled === 1
                ? async () => {
                  const otelName = sidecarContainers['otel-collector'];
                  if (!otelName) return '';
                  const dest = join(outDir, `${stage.id}-traces.jsonl`);
                  const cp = await runCmd([
                    'docker',
                    'cp',
                    `${otelName}:/out/traces.jsonl`,
                    dest,
                  ]);
                  if (cp.code !== 0) return '';
                  return await Deno.readTextFile(dest).catch(() => '');
                }
                : undefined,
            });
          },
        });
        if (otelEnabled === 1) s10OnFootprint = sess.footprint;
        else s10OffFootprint = sess.footprint;
      },
    });

    // 3. Track S2 (in_process)
    console.error(`[${stage.id}] Running S2 (In-Process BFF)...`);
    const s2Sess = await runSpikeSession({
      stage,
      track: 's2',
      phaseLabel: 'in-process',
      dockerHost,
      cpuPlan,
      env: {
        MODE: 'in_process',
        READER_TOKEN: 'tok-reader',
        WRITER_TOKEN: 'tok-writer',
        ADMIN_TOKEN: 'tok-admin',
        AUTH_SECRET: 'wave2-s8-benchmark-secret',
      },
      sidecars: [],
      outDir,
      fn: async ({ baseUrl }) => {
        return await runS2({
          baseUrl,
          concurrency: 16,
          durationMs: 4000,
        });
      },
    });

    stageResults[stage.id] = {
      label: stage.label,
      image: stage.image,
      s8: {
        passed: s8Sess.result.s8.passed,
        footprint: s8Sess.footprint,
        result: s8Sess.result.s8,
        liveProtocolCheck: s8Sess.result.liveProtocolCheck,
      },
      s10: {
        passed: s10Result.passed,
        footprint: { otelOff: s10OffFootprint, otelOn: s10OnFootprint },
        result: s10Result,
      },
      s2InProcess: {
        passed: s2Sess.result.passed,
        footprint: s2Sess.footprint,
        result: s2Sess.result,
      },
    };
  }

  let microDx: unknown = null;
  try {
    microDx = JSON.parse(await Deno.readTextFile(join(outDir, 'micro-dx.json')));
  } catch {
    // ignore if not generated yet
  }

  let preOptimizationFromWeb: unknown = null;
  try {
    const prev = JSON.parse(
      await Deno.readTextFile(join(outDir, 'summary-fromweb-baseline.json')),
    );
    preOptimizationFromWeb = {
      generatedAt: prev.generatedAt,
      note: 'Captured prior to replacing HttpServerResponse.fromWeb(res) with zero-copy HttpServerResponse.raw(res, { status: res.status })',
      'stage-a': prev.stages?.['stage-a'],
      'stage-b1': prev.stages?.['stage-b1'],
    };
  } catch {
    // ignore if absent
  }

  // Load verified baseline metrics from Wave 2 and Wave 3
  const wave2Baseline = JSON.parse(
    await Deno.readTextFile(
      '/home/agent/projects/laravel-framework-benchmarking-2026/results/subsystems/wave2/summary.json',
    ),
  );
  const wave3Baseline = JSON.parse(
    await Deno.readTextFile(
      '/home/agent/projects/laravel-framework-benchmarking-2026/results/subsystems/wave3/summary.json',
    ),
  );

  const summary = {
    spike: 'effect-orpc2',
    generatedAt: new Date().toISOString(),
    dockerHost,
    cpuPlan,
    stages: stageResults,
    preOptimizationFromWeb,
    microDx,
    baselines: {
      wave2S8: {
        netscript: wave2Baseline.targets['netscript-s8'],
        encore: wave2Baseline.targets['encore-s8'],
        nestjs: wave2Baseline.targets['nestjs-s8'],
        'laravel-rust': wave2Baseline.targets['laravel-rust-s8'],
      },
      wave2S2InProcess: {
        'netscript-in-process': wave2Baseline.targets['netscript-s2-in-process'],
        'netscript-http': wave2Baseline.targets['netscript-s2-http'],
        encore: wave2Baseline.targets['encore-s2'],
        nestjs: wave2Baseline.targets['nestjs-s2'],
        'laravel-rust': wave2Baseline.targets['laravel-rust-s2'],
      },
      wave3S10: {
        netscript: wave3Baseline.targets['netscript-s10'],
        encore: wave3Baseline.targets['encore-s10'],
        nestjs: wave3Baseline.targets['nestjs-s10'],
        'laravel-rust': wave3Baseline.targets['laravel-rust-s10'],
      },
    },
  };

  await Deno.writeTextFile(
    join(outDir, 'summary.json'),
    JSON.stringify(summary, null, 2) + '\n',
  );
  console.error(`\nWrote ${join(outDir, 'summary.json')}`);
}

if (import.meta.main) {
  try {
    await main();
  } finally {
    await emergencyCleanup();
  }
}
