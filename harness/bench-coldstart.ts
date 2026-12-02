import { parseArgs } from "jsr:@std/cli@1/parse-args";
import { exists } from "jsr:@std/fs@1/exists";
import { join, resolve } from "jsr:@std/path@1";
import {
  type DbConnectionDetails,
  getAppSpec,
  loadApps,
  renderEnv,
  REPO_ROOT,
} from "./apps.ts";
import { percentile } from "./analyze.ts";
import {
  buildAppImage,
  getDockerHost,
  getImageSize,
  imageExists,
  removeContainers,
  removeNetwork,
  removeVolume,
  runCmd,
  waitForDb,
} from "./docker.ts";

export interface ColdStartResult {
  app: string;
  label: string;
  db: string;
  image: string;
  imageSizeBytes: number;
  imageSizeMB: number;
  imageSizeMiB: number;
  trials: number;
  totalMs: {
    p01: number;
    p05: number;
    p50: number;
    p95: number;
    p99: number;
    min: number;
    max: number;
    mean: number;
  };
  afterDockerRunMs: {
    p50: number;
    p95: number;
  };
  warmUpMs: {
    p50: number;
  };
  rawTotalMs: number[];
  rawDockerRunMs: number[];
  rawAfterDockerRunMs: number[];
  recordedAt: string;
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    p01: Math.round(percentile(sorted, 1)!),
    p05: Math.round(percentile(sorted, 5)!),
    p50: Math.round(percentile(sorted, 50)!),
    p95: Math.round(percentile(sorted, 95)!),
    p99: Math.round(percentile(sorted, 99)!),
    min: Math.round(sorted[0]),
    max: Math.round(sorted[sorted.length - 1]),
    mean: Number(mean.toFixed(1)),
  };
}

function getDinDHostname(): string {
  const host = getDockerHost();
  const u = new URL(host.replace(/^tcp:\/\//, "http://"));
  return u.hostname;
}

async function rawHttpGetStatus(
  hostname: string,
  port: number,
  pathWithQuery: string,
  hostHeader: string,
  timeoutMs = 2000,
): Promise<number> {
  let conn: Deno.TcpConn | null = null;
  const timer = setTimeout(() => {
    try {
      conn?.close();
    } catch {
      // ignore
    }
  }, timeoutMs);
  try {
    conn = await Deno.connect({ hostname, port });
    const req = new TextEncoder().encode(
      `GET ${pathWithQuery} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
    );
    let sent = 0;
    while (sent < req.length) {
      sent += await conn.write(req.subarray(sent));
    }
    const buf = new Uint8Array(1024);
    const dec = new TextDecoder();
    let acc = "";
    while (true) {
      const n = await conn.read(buf);
      if (n === null) break;
      acc += dec.decode(buf.subarray(0, n));
      const nl = acc.indexOf("\r\n");
      if (nl !== -1) {
        const line = acc.slice(0, nl);
        const match = line.match(/^HTTP\/\d\.\d\s+(\d{3})\b/);
        return match ? Number.parseInt(match[1], 10) : 0;
      }
      if (acc.length > 4096) break;
    }
    return 0;
  } finally {
    clearTimeout(timer);
    try {
      conn?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForHttp200(
  hostname: string,
  port: number,
  pathWithQuery: string,
  hostHeader: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      const status = await rawHttpGetStatus(
        hostname,
        port,
        pathWithQuery,
        hostHeader,
        2000,
      );
      if (status === 200) return;
      if (status > 0) lastStatus = status;
    } catch {
      // connection refused, reset, or starting up
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(
    `Timed out waiting for HTTP 200 on http://${hostname}:${port}${pathWithQuery} (Host: ${hostHeader}, lastStatus=${lastStatus})`,
  );
}

export async function benchColdStartApp(
  appId: string,
  trials: number,
  hostPort: number,
): Promise<ColdStartResult> {
  const spec = await getAppSpec(appId);
  if (!(await imageExists(spec.image))) {
    await buildAppImage(spec.dockerfile, spec.buildContext, spec.image);
  }
  const imgSize = await getImageSize(spec.image);
  const dindHost = getDinDHostname();

  const suffix = `cs-${appId}-${Date.now().toString(36)}`;
  const netName = `bench-net-${suffix}`;
  const dbVol = `bench-vol-${suffix}`;
  const dbCont = `bench-db-${suffix}`;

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

  const rawTotalMs: number[] = [];
  const rawDockerRunMs: number[] = [];
  const rawAfterDockerRunMs: number[] = [];
  const warmSamples: number[] = [];

  try {
    await runCmd(["docker", "network", "create", netName]);
    await runCmd(["docker", "volume", "create", dbVol]);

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
    const dbMount = spec.db === "mysql"
      ? "/var/lib/mysql"
      : "/var/lib/postgresql";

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
      `${dbVol}:${dbMount}`,
      ...dbEnvArgs,
      dbImage,
    ]);
    if (dbRun.code !== 0) throw new Error(`DB boot failed: ${dbRun.stderr}`);
    await waitForDb(dbCont, spec.db, dbPassword, dbName);

    if (spec.migrateCmd && spec.migrateCmd.length > 0) {
      const mig = await runCmd([
        "docker",
        "run",
        "--rm",
        "--network",
        netName,
        "--cpus=2.0",
        "--cpuset-cpus=4,5",
        ...envFlags,
        spec.image,
        ...spec.migrateCmd,
      ]);
      if (mig.code !== 0) {
        throw new Error(`Migrate failed for ${appId}: ${mig.stderr}`);
      }
    }

    for (let i = 1; i <= trials; i++) {
      const contName = `bench-cs-${appId}-${i}`;
      const reqPath = `${spec.healthPath}?trial=${i}`;
      const t0 = performance.now();
      try {
        const res = await runCmd([
          "docker",
          "run",
          "-d",
          "--name",
          contName,
          "--network",
          netName,
          "--cpus=1.0",
          "--cpuset-cpus=2",
          "--memory=4g",
          "--memory-swap=4g",
          "-p",
          `${hostPort}:${spec.port}`,
          ...envFlags,
          spec.image,
        ]);
        const tAfterRun = performance.now();
        if (res.code !== 0) {
          throw new Error(`docker run failed on trial ${i}: ${res.stderr}`);
        }
        await waitForHttp200(dindHost, hostPort, reqPath, "proxy");
        const t200 = performance.now();
        rawTotalMs.push(Number((t200 - t0).toFixed(2)));
        rawDockerRunMs.push(Number((tAfterRun - t0).toFixed(2)));
        rawAfterDockerRunMs.push(Number((t200 - tAfterRun).toFixed(2)));

        // Warm measurement
        for (let w = 0; w < 3; w++) {
          const wt0 = performance.now();
          const st = await rawHttpGetStatus(
            dindHost,
            hostPort,
            reqPath,
            "proxy",
          );
          if (st !== 200) {
            throw new Error(`Warm /up probe returned HTTP ${st} for ${appId}`);
          }
          warmSamples.push(performance.now() - wt0);
        }
      } finally {
        await removeContainers([contName]);
      }
      if (i % 10 === 0 || i === trials) {
        console.log(
          `[coldstart] ${appId}: ${i}/${trials} trials complete (latest=${
            rawTotalMs.at(-1)
          }ms)`,
        );
      }
    }
  } finally {
    await removeContainers([dbCont]);
    await removeNetwork(netName);
    await removeVolume(dbVol);
  }

  const afterStats = summarize(rawAfterDockerRunMs);
  const warmStats = summarize(warmSamples);

  return {
    app: spec.id,
    label: spec.label,
    db: spec.db,
    image: spec.image,
    imageSizeBytes: imgSize.bytes,
    imageSizeMB: imgSize.mb,
    imageSizeMiB: imgSize.mib,
    trials,
    totalMs: summarize(rawTotalMs),
    afterDockerRunMs: { p50: afterStats.p50, p95: afterStats.p95 },
    warmUpMs: { p50: warmStats.p50 },
    rawTotalMs,
    rawDockerRunMs,
    rawAfterDockerRunMs,
    recordedAt: new Date().toISOString(),
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["app", "trials", "port", "out"],
    default: { trials: "30", port: "18088", out: "results/coldstart" },
  });
  if (!args.app) {
    console.error(
      "Usage: deno run -A harness/bench-coldstart.ts --app <id|upstream|all> [--trials 30]",
    );
    Deno.exit(2);
  }
  const trials = Number.parseInt(args.trials, 10);
  const port = Number.parseInt(args.port, 10);
  const outRoot = resolve(REPO_ROOT, args.out);
  await Deno.mkdir(outRoot, { recursive: true });

  const apps = await loadApps();
  let appIds: string[];
  if (args.app === "upstream") {
    appIds = Object.values(apps).filter((a) => a.category === "upstream").map((
      a,
    ) => a.id);
  } else if (args.app === "all") {
    appIds = Object.keys(apps);
  } else {
    appIds = args.app.split(",").map((s) => s.trim()).filter(Boolean);
  }

  const results: ColdStartResult[] = [];
  for (const id of appIds) {
    const res = await benchColdStartApp(id, trials, port);
    results.push(res);
    await Deno.writeTextFile(
      join(outRoot, `${id}.json`),
      JSON.stringify(res, null, 2) + "\n",
    );
  }

  // Merge with existing per-app JSONs in outRoot for combined summary
  const allResults: ColdStartResult[] = [];
  for await (const entry of Deno.readDir(outRoot)) {
    if (
      entry.isFile && entry.name.endsWith(".json") &&
      entry.name !== "summary.json"
    ) {
      allResults.push(
        JSON.parse(await Deno.readTextFile(join(outRoot, entry.name))),
      );
    }
  }
  allResults.sort((a, b) => a.totalMs.p50 - b.totalMs.p50);
  await Deno.writeTextFile(
    join(outRoot, "summary.json"),
    JSON.stringify(allResults, null, 2) + "\n",
  );

  const lines = [
    "# Cold-Start & Image Footprint Summary",
    "",
    "| App | DB | Image (MB) | Trials | p01 (ms) | p05 (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Warm /up p50 (ms) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...allResults.map((r) =>
      `| ${r.app} | ${r.db} | ${
        r.imageSizeMB.toFixed(1)
      } | ${r.trials} | ${r.totalMs.p01} | ${r.totalMs.p05} | ${r.totalMs.p50} | ${r.totalMs.p95} | ${r.totalMs.p99} | ${r.warmUpMs.p50} |`
    ),
    "",
  ];
  await Deno.writeTextFile(join(outRoot, "summary.md"), lines.join("\n"));
  if (await exists(join(outRoot, "summary.md"))) {
    console.log(lines.join("\n"));
  }
}
