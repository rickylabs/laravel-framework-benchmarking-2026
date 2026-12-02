import { parseArgs } from "jsr:@std/cli@1/parse-args";
import { join, resolve } from "jsr:@std/path@1";
import {
  type AppSpec,
  type DbConnectionDetails,
  getAppSpec,
  renderEnv,
  REPO_ROOT,
} from "./apps.ts";
import {
  buildAppImage,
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
} from "./docker.ts";

interface StatsSample {
  ts: string;
  tsMs: number;
  role: "app" | "proxy" | "db" | "k6";
  container: string;
  cpuPct: number;
  memMiB: number;
  memUsageRaw: string;
  memPct: number;
  netIo: string;
  pids: number;
}

function usage(): never {
  console.error(
    "Usage: deno run -A harness/run-app.ts --app <id> --profile <steady|ramp|ceiling|smoke> [--run <n>] [--out-dir <dir>] [--image-override <tag>] [--build]",
  );
  Deno.exit(2);
}

async function captureTailLog(
  container: string,
  destPath: string,
): Promise<void> {
  const res = await runCmd([
    "sh",
    "-c",
    'DOCKER_HOST="$1" docker logs --tail 200 "$2" 2>&1',
    "_",
    getDockerHost(),
    container,
  ]);
  await Deno.writeTextFile(destPath, res.stdout).catch(() => {});
}

async function captureAppExitState(
  container: string,
  image: string,
  destPath: string,
): Promise<void> {
  const res = await runCmd([
    "docker",
    "inspect",
    "--format",
    "{{json .State}}",
    container,
  ]);
  let payload: Record<string, unknown> = {
    container,
    image,
    Status: "unknown",
    ExitCode: null,
    OOMKilled: null,
    Error: res.stderr.trim() || "docker inspect failed",
    capturedAt: new Date().toISOString(),
  };
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const state = JSON.parse(res.stdout.trim()) as {
        Status?: string;
        ExitCode?: number;
        OOMKilled?: boolean;
        Error?: string;
        Running?: boolean;
        Pid?: number;
        StartedAt?: string;
        FinishedAt?: string;
      };
      payload = {
        container,
        image,
        Status: state.Status ?? "unknown",
        ExitCode: state.ExitCode ?? null,
        OOMKilled: state.OOMKilled ?? null,
        Error: state.Error ?? "",
        Running: state.Running ?? null,
        Pid: state.Pid ?? null,
        StartedAt: state.StartedAt ?? null,
        FinishedAt: state.FinishedAt ?? null,
        capturedAt: new Date().toISOString(),
      };
    } catch {
      // keep fallback payload
    }
  }
  await Deno.writeTextFile(destPath, JSON.stringify(payload, null, 2) + "\n")
    .catch(() => {});
}

async function ensureInfraImages(forceBuild: boolean): Promise<void> {
  if (forceBuild || !(await imageExists("chirper-proxy:latest"))) {
    await buildAppImage(
      "docker/Dockerfile.proxy",
      "docker",
      "chirper-proxy:latest",
    );
  }
  if (forceBuild || !(await imageExists("chirper-k6:latest"))) {
    await buildK6Image();
  }
}

async function sampleContainerStats(
  containers: { name: string; role: "app" | "proxy" | "db" | "k6" }[],
): Promise<StatsSample[]> {
  if (containers.length === 0) return [];
  const roleByName = new Map(containers.map((c) => [c.name, c.role]));
  const res = await runCmd([
    "docker",
    "stats",
    "--no-stream",
    "--format",
    "{{json .}}",
    ...containers.map((c) => c.name),
  ]);
  if (res.code !== 0) {
    // k6 might have exited mid-tick; retry without k6
    const core = containers.filter((c) => c.role !== "k6");
    if (core.length === 0 || core.length === containers.length) return [];
    return await sampleContainerStats(core);
  }
  const now = new Date();
  const ts = now.toISOString();
  const tsMs = now.getTime();
  const samples: StatsSample[] = [];
  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        Name?: string;
        CPUPerc?: string;
        MemUsage?: string;
        MemPerc?: string;
        NetIO?: string;
        PIDs?: string;
      };
      const name = obj.Name ?? "";
      const role = roleByName.get(name);
      if (!role) continue;
      samples.push({
        ts,
        tsMs,
        role,
        container: name,
        cpuPct: parseCpuPct(obj.CPUPerc ?? "0"),
        memMiB: Number(parseSizeToMiB(obj.MemUsage ?? "0MiB").toFixed(2)),
        memUsageRaw: obj.MemUsage ?? "",
        memPct: parseCpuPct(obj.MemPerc ?? "0"),
        netIo: obj.NetIO ?? "",
        pids: Number.parseInt(obj.PIDs ?? "0", 10) || 0,
      });
    } catch {
      // ignore malformed partial line
    }
  }
  return samples;
}

async function waitForProxyHealth(
  net: string,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastOut = "";
  while (Date.now() < deadline) {
    const res = await runCmd([
      "docker",
      "run",
      "--rm",
      "--network",
      net,
      "--entrypoint",
      "sh",
      "chirper-k6:latest",
      "-c",
      "curl -sS -o /dev/null -w '%{http_code}' http://proxy/up",
    ]);
    if (res.code === 0 && res.stdout.trim() === "200") {
      return;
    }
    lastOut = `${res.stdout.trim()} ${res.stderr.trim()}`.trim();
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `Timed out waiting for http://proxy/up == 200 (last: ${lastOut})`,
  );
}

async function preflightCheckProxy(net: string): Promise<void> {
  // Check /api/v1/chirps raw headers + decoded body and /api/v1/chirps/1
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
    "docker",
    "run",
    "--rm",
    "--network",
    net,
    "--entrypoint",
    "sh",
    "chirper-k6:latest",
    "-c",
    probeScript,
  ]);
  if (res.code !== 0) {
    throw new Error(`Preflight curl failed: ${res.stderr || res.stdout}`);
  }
  const out = res.stdout;
  const statusMatch = out.match(/^STATUS:(\d+)/m);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  if (status !== 200) {
    throw new Error(
      `Preflight /api/v1/chirps returned HTTP ${status}:\n${out.slice(0, 600)}`,
    );
  }
  const hasGzip = /^content-encoding:\s*gzip\b/im.test(out);
  const hasVary = /^vary:.*accept-encoding/im.test(out);
  if (!hasGzip || !hasVary) {
    throw new Error(
      `Preflight /api/v1/chirps missing gzip/Vary headers (gzip=${hasGzip}, vary=${hasVary}):\n${
        out.slice(0, 600)
      }`,
    );
  }
  const bodyIdx = out.indexOf("BODY_DECODED:");
  const jsonRaw = bodyIdx >= 0
    ? out.slice(bodyIdx + "BODY_DECODED:".length).trim()
    : "";
  const parsed = JSON.parse(jsonRaw) as {
    data?: unknown[];
    results?: unknown[];
  };
  const rows = Array.isArray(parsed.data)
    ? parsed.data
    : Array.isArray(parsed.results)
    ? parsed.results
    : null;
  if (!rows || rows.length !== 50) {
    throw new Error(
      `Preflight /api/v1/chirps expected 50 rows, got ${
        rows?.length ?? "invalid"
      }`,
    );
  }

  // Also check /api/v1/chirps/1 gzip + 200
  const detailRes = await runCmd([
    "docker",
    "run",
    "--rm",
    "--network",
    net,
    "--entrypoint",
    "sh",
    "chirper-k6:latest",
    "-c",
    "curl -fsS -D - -o /dev/null -H 'Accept: application/json' -H 'Accept-Encoding: gzip' http://proxy/api/v1/chirps/1 | tr -d '\\r'",
  ]);
  if (detailRes.code !== 0) {
    throw new Error(`Preflight /api/v1/chirps/1 failed: ${detailRes.stderr}`);
  }
  if (!/^content-encoding:\s*gzip\b/im.test(detailRes.stdout)) {
    throw new Error(
      `Preflight /api/v1/chirps/1 missing Content-Encoding: gzip:\n${detailRes.stdout}`,
    );
  }
}

export async function runAppBenchmark(opts: {
  appId: string;
  profile: "steady" | "ramp" | "ceiling" | "smoke";
  runNumber: number;
  outDir: string;
  forceBuild?: boolean;
  imageOverride?: string;
}): Promise<void> {
  const dockerHost = getDockerHost();
  const spec: AppSpec = await getAppSpec(opts.appId);
  await ensureInfraImages(Boolean(opts.forceBuild));

  const effectiveImage = opts.imageOverride ?? spec.image;
  if (opts.imageOverride) {
    if (!(await imageExists(effectiveImage))) {
      throw new Error(
        `Override image '${effectiveImage}' does not exist on ${dockerHost}`,
      );
    }
  } else if (opts.forceBuild || !(await imageExists(effectiveImage))) {
    await buildAppImage(spec.dockerfile, spec.buildContext, effectiveImage);
  }

  await Deno.mkdir(opts.outDir, { recursive: true });

  const suffix = `${opts.appId}-${opts.profile}-r${opts.runNumber}-${
    Date.now().toString(36)
  }`;
  const netName = `bench-net-${suffix}`;
  const dbVol = `bench-vol-${suffix}`;
  const dbCont = `bench-db-${suffix}`;
  const appCont = `bench-app-${suffix}`;
  const proxyCont = `bench-proxy-${suffix}`;
  const k6Cont = `bench-k6-${suffix}`;

  const dbPassword = "chirper";
  const dbName = "chirper";
  const dbUser = spec.db === "mysql" ? "root" : "postgres";
  const dbPort = spec.db === "mysql" ? 3306 : 5432;

  const dbConn: DbConnectionDetails = {
    host: "db",
    port: dbPort,
    name: dbName,
    user: dbUser,
    password: dbPassword,
    databaseUrl: spec.db === "mysql"
      ? `mysql://${dbUser}:${dbPassword}@db:${dbPort}/${dbName}`
      : `postgres://${dbUser}:${dbPassword}@db:${dbPort}/${dbName}`,
    mysql2Url: `mysql2://${dbUser}:${dbPassword}@db:${dbPort}/${dbName}`,
  };

  const resolvedEnv = renderEnv(spec.env, dbConn, "http://proxy");
  const envFlags: string[] = [];
  for (const [k, v] of Object.entries(resolvedEnv)) {
    envFlags.push("-e", `${k}=${v}`);
  }

  let statsStop = false;
  let statsPromise: Promise<void> | null = null;
  let k6Running = false;
  let appCreated = false;
  let proxyCreated = false;
  let diagnosticsCaptured = false;

  const captureDiagnostics = async () => {
    if (diagnosticsCaptured) return;
    diagnosticsCaptured = true;
    if (appCreated) {
      await captureAppExitState(
        appCont,
        effectiveImage,
        join(opts.outDir, "app-exit.json"),
      );
      await captureTailLog(appCont, join(opts.outDir, "app.tail.log"));
    }
    if (proxyCreated) {
      await captureTailLog(proxyCont, join(opts.outDir, "proxy.tail.log"));
    }
  };

  try {
    console.log(
      `[harness] Creating isolated network ${netName} and volume ${dbVol} on ${dockerHost}`,
    );
    const netRes = await runCmd(["docker", "network", "create", netName]);
    if (netRes.code !== 0) {
      throw new Error(`docker network create failed: ${netRes.stderr}`);
    }
    const volRes = await runCmd(["docker", "volume", "create", dbVol]);
    if (volRes.code !== 0) {
      throw new Error(`docker volume create failed: ${volRes.stderr}`);
    }

    // 1. Boot DB (4 vCPU: 4,5,12,13; 4g RAM)
    const dbImage = spec.db === "mysql"
      ? ((await imageExists("mysql:8.4"))
        ? "mysql:8.4"
        : "mirror.gcr.io/library/mysql:8.4")
      : ((await imageExists("postgres:18"))
        ? "postgres:18"
        : "mirror.gcr.io/library/postgres:18");
    const dbEnvArgs = spec.db === "mysql"
      ? [
        "-e",
        `MYSQL_ROOT_PASSWORD=${dbPassword}`,
        "-e",
        `MYSQL_DATABASE=${dbName}`,
      ]
      : [
        "-e",
        `POSTGRES_PASSWORD=${dbPassword}`,
        "-e",
        `POSTGRES_DB=${dbName}`,
      ];
    const dbMountTarget = spec.db === "mysql"
      ? "/var/lib/mysql"
      : "/var/lib/postgresql";
    console.log(
      `[harness] Starting ${dbImage} (${dbCont}) with cpuset=4,5,12,13 mem=4g`,
    );
    const dbRun = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      dbCont,
      "--network",
      netName,
      "--network-alias",
      "db",
      "--cpus=4.0",
      "--cpuset-cpus=4,5,12,13",
      "--memory=4g",
      "--memory-swap=4g",
      "-v",
      `${dbVol}:${dbMountTarget}`,
      ...dbEnvArgs,
      dbImage,
    ]);
    if (dbRun.code !== 0) {
      throw new Error(`Failed starting DB container: ${dbRun.stderr}`);
    }
    await waitForDb(dbCont, spec.db, dbPassword, dbName);
    console.log(`[harness] DB ${dbCont} ready`);

    // 2. Migrate + Seed (if migrateCmd defined)
    if (spec.migrateCmd && spec.migrateCmd.length > 0) {
      console.log(
        `[harness] Running migrate/seed for ${spec.id}: ${
          spec.migrateCmd.join(" ")
        }`,
      );
      const migRes = await runCmd(
        [
          "docker",
          "run",
          "--rm",
          "--network",
          netName,
          "--cpus=2.0",
          "--cpuset-cpus=4,5",
          ...envFlags,
          effectiveImage,
          ...spec.migrateCmd,
        ],
        { inherit: true },
      );
      if (migRes.code !== 0) {
        throw new Error(
          `Migration failed for ${spec.id} (exit ${migRes.code})`,
        );
      }
      const counts = await verifySeedData(
        dbCont,
        spec.db,
        dbPassword,
        dbName,
        spec.tableNames.authors,
        spec.tableNames.chirps,
      );
      console.log(
        `[harness] Verified seed data: ${counts.authors} authors, ${counts.chirps} chirps`,
      );
    }

    // 3. Boot App (1 vCPU: core 2, sibling 10 idle, 4g RAM)
    console.log(
      `[harness] Starting app ${effectiveImage} (${appCont}) with cpuset=2 cpus=1.0 mem=4g`,
    );
    const appRun = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      appCont,
      "--network",
      netName,
      "--network-alias",
      "app",
      "--cpus=1.0",
      "--cpuset-cpus=2",
      "--memory=4g",
      "--memory-swap=4g",
      ...envFlags,
      effectiveImage,
    ]);
    if (appRun.code !== 0) {
      throw new Error(`Failed starting app container: ${appRun.stderr}`);
    }
    appCreated = true;

    // 4. Boot Uniform Edge Proxy (2 vCPU: 3,11; 1g RAM)
    console.log(
      `[harness] Starting proxy chirper-proxy:latest (${proxyCont}) -> app:${spec.port}`,
    );
    const proxyRun = await runCmd([
      "docker",
      "run",
      "-d",
      "--name",
      proxyCont,
      "--network",
      netName,
      "--network-alias",
      "proxy",
      "--cpus=2.0",
      "--cpuset-cpus=3,11",
      "--memory=1g",
      "--memory-swap=1g",
      "-e",
      "UPSTREAM_HOST=app",
      "-e",
      `UPSTREAM_PORT=${spec.port}`,
      "-e",
      `PROXY_FORWARDED_PROTO=${spec.proxyForwardedProto}`,
      "chirper-proxy:latest",
    ]);
    if (proxyRun.code !== 0) {
      throw new Error(`Failed starting proxy container: ${proxyRun.stderr}`);
    }
    proxyCreated = true;

    // 5. Wait for /up = 200 and run preflight checks
    await waitForProxyHealth(netName);
    if (!spec.migrateCmd) {
      const counts = await verifySeedData(
        dbCont,
        spec.db,
        dbPassword,
        dbName,
        spec.tableNames.authors,
        spec.tableNames.chirps,
      );
      console.log(
        `[harness] Verified post-boot seed data: ${counts.authors} authors, ${counts.chirps} chirps`,
      );
    }
    await preflightCheckProxy(netName);
    console.log(
      `[harness] Preflight verified: /up=200, /api/v1/chirps=200 + gzip + Vary + 50 rows`,
    );

    // 6. Capture idle baseline RAM
    const idleStats = await sampleContainerStats([
      { name: appCont, role: "app" },
      { name: proxyCont, role: "proxy" },
      { name: dbCont, role: "db" },
    ]);
    const idleAppMemMiB = idleStats.find((s) => s.role === "app")?.memMiB ??
      null;
    console.log(`[harness] Idle app memory: ${idleAppMemMiB ?? "n/a"} MiB`);

    // 7. Start 1s stats collector into stats.jsonl
    const statsFile = join(opts.outDir, "stats.jsonl");
    await Deno.writeTextFile(statsFile, "");
    statsPromise = (async () => {
      while (!statsStop) {
        const targets: { name: string; role: "app" | "proxy" | "db" | "k6" }[] =
          [
            { name: appCont, role: "app" },
            { name: proxyCont, role: "proxy" },
            { name: dbCont, role: "db" },
          ];
        if (k6Running) targets.push({ name: k6Cont, role: "k6" });
        const rows = await sampleContainerStats(targets);
        if (rows.length > 0) {
          const lines = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
          await Deno.writeTextFile(statsFile, lines, { append: true });
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();

    // 8. Run k6 (2 vCPU: 6,7; 8g RAM)
    console.log(
      `[harness] Launching k6 profile=${opts.profile} (${k6Cont}) with cpuset=6,7 mem=8g`,
    );
    const k6Create = await runCmd([
      "docker",
      "create",
      "--name",
      k6Cont,
      "--network",
      netName,
      "--cpus=2.0",
      "--cpuset-cpus=6,7",
      "--memory=8g",
      "--memory-swap=8g",
      "chirper-k6:latest",
      "http://proxy",
      opts.profile,
    ]);
    if (k6Create.code !== 0) {
      throw new Error(`Failed creating k6 container: ${k6Create.stderr}`);
    }
    k6Running = true;
    const k6Start = await runCmd(["docker", "start", "-a", k6Cont], {
      inherit: true,
    });
    k6Running = false;

    statsStop = true;
    if (statsPromise) await statsPromise;

    // 9. Copy results out from k6 container
    const cpRes = await runCmd([
      "docker",
      "cp",
      `${k6Cont}:/results/.`,
      opts.outDir,
    ]);
    if (cpRes.code !== 0) {
      throw new Error(
        `Failed copying k6 results from ${k6Cont}: ${cpRes.stderr}`,
      );
    }

    // Save metadata + image size
    const imgSize = await getImageSize(effectiveImage);
    const gitRevRes = await runCmd(["git", "rev-parse", "HEAD"]);
    const meta = {
      app: spec.id,
      label: spec.label,
      db: spec.db,
      profile: opts.profile,
      runNumber: opts.runNumber,
      image: effectiveImage,
      configuredImage: spec.image,
      imageOverride: opts.imageOverride ?? null,
      imageSizeBytes: imgSize.bytes,
      imageSizeMB: imgSize.mb,
      imageSizeMiB: imgSize.mib,
      idleAppMemMiB,
      env: resolvedEnv,
      gitCommit: gitRevRes.code === 0 ? gitRevRes.stdout.trim() : null,
      dockerHost,
      pinning: {
        app: "--cpus=1.0 --cpuset-cpus=2 --memory=4g --memory-swap=4g",
        proxy: "--cpus=2.0 --cpuset-cpus=3,11 --memory=1g --memory-swap=1g",
        db: "--cpus=4.0 --cpuset-cpus=4,5,12,13 --memory=4g --memory-swap=4g",
        k6: "--cpus=2.0 --cpuset-cpus=6,7 --memory=8g --memory-swap=8g",
      },
      k6ExitCode: k6Start.code,
      completedAt: new Date().toISOString(),
    };
    await Deno.writeTextFile(
      join(opts.outDir, "meta.json"),
      JSON.stringify(meta, null, 2) + "\n",
    );

    // Always capture container exit state & tail logs (app + proxy) before cleanup
    await captureDiagnostics();

    if (k6Start.code !== 0) {
      const appLogs = await runCmd([
        "docker",
        "logs",
        "--tail",
        "100",
        appCont,
      ]);
      await Deno.writeTextFile(
        join(opts.outDir, "app-error.log"),
        appLogs.stdout + "\n" + appLogs.stderr,
      );
      throw new Error(
        `k6 exited with status ${k6Start.code}; see ${
          join(opts.outDir, "app-error.log")
        }`,
      );
    }

    console.log(`[harness] Run complete -> ${opts.outDir}`);
  } finally {
    statsStop = true;
    if (statsPromise) {
      await statsPromise.catch(() => {});
    }
    await captureDiagnostics().catch(() => {});
    console.log(`[harness] Tearing down containers, network, and volume...`);
    await removeContainers([k6Cont, proxyCont, appCont, dbCont]);
    await removeNetwork(netName);
    await removeVolume(dbVol);
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: [
      "app",
      "profile",
      "run",
      "out",
      "out-dir",
      "image-override",
      "image",
    ],
    boolean: ["build", "help"],
    default: { run: "1", build: false },
  });
  if (args.help || !args.app || !args.profile) {
    usage();
  }
  const profile = args.profile;
  if (
    profile !== "steady" && profile !== "ramp" && profile !== "ceiling" &&
    profile !== "smoke"
  ) {
    throw new Error(
      `Invalid --profile '${profile}'. Expected steady|ramp|ceiling|smoke`,
    );
  }
  const runNumber = Number.parseInt(args.run, 10);
  if (!Number.isFinite(runNumber) || runNumber < 1) {
    throw new Error(`Invalid --run '${args.run}'`);
  }
  const outArg = args["out-dir"] ?? args.out;
  const outDir = resolve(
    REPO_ROOT,
    outArg ?? join("results", args.app, profile, String(runNumber)),
  );
  const imageOverride = args["image-override"] ?? args.image;
  await runAppBenchmark({
    appId: args.app,
    profile,
    runNumber,
    outDir,
    forceBuild: args.build,
    imageOverride,
  });
}
