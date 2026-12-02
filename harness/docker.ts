import { join, resolve } from "jsr:@std/path@1";
import { REPO_ROOT } from "./apps.ts";

export const DEFAULT_DOCKER_HOST = "tcp://framework-bench-dind:2375";

export function getDockerHost(): string {
  const host = Deno.env.get("DOCKER_HOST") || DEFAULT_DOCKER_HOST;
  if (host.includes("netscript-dind")) {
    throw new Error(
      `Refusing forbidden DOCKER_HOST '${host}'; must use ${DEFAULT_DOCKER_HOST}`,
    );
  }
  return host;
}

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function runCmd(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string>; inherit?: boolean } = {},
): Promise<CmdResult> {
  const env = {
    ...Deno.env.toObject(),
    DOCKER_HOST: getDockerHost(),
    ...(opts.env ?? {}),
  };
  const command = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    stdout: opts.inherit ? "inherit" : "piped",
    stderr: opts.inherit ? "inherit" : "piped",
  });
  const out = await command.output();
  const dec = new TextDecoder();
  return {
    code: out.code,
    stdout: opts.inherit ? "" : dec.decode(out.stdout),
    stderr: opts.inherit ? "" : dec.decode(out.stderr),
  };
}

export async function dockerOutput(
  args: string[],
  cwd?: string,
): Promise<string> {
  const res = await runCmd(["docker", ...args], { cwd });
  if (res.code !== 0) {
    throw new Error(
      `docker ${args.join(" ")} failed (exit ${res.code}): ${
        res.stderr.trim() || res.stdout.trim()
      }`,
    );
  }
  return res.stdout.trim();
}

export async function dockerRunInherit(
  args: string[],
  cwd?: string,
): Promise<number> {
  const res = await runCmd(["docker", ...args], { cwd, inherit: true });
  return res.code;
}

export function parseCpuPct(raw: string): number {
  const cleaned = raw.trim().replace("%", "");
  const v = Number.parseFloat(cleaned);
  return Number.isFinite(v) ? v : 0;
}

export function parseSizeToMiB(raw: string): number {
  const first = raw.split("/")[0].trim();
  const match = first.match(/^([0-9.]+)\s*([a-zA-Z]+)$/);
  if (!match) return 0;
  const num = Number.parseFloat(match[1]);
  const unit = match[2];
  switch (unit) {
    case "B":
      return num / (1024 * 1024);
    case "KiB":
      return num / 1024;
    case "kB":
      return (num * 1000) / (1024 * 1024);
    case "MiB":
      return num;
    case "MB":
      return (num * 1_000_000) / (1024 * 1024);
    case "GiB":
      return num * 1024;
    case "GB":
      return (num * 1_000_000_000) / (1024 * 1024);
    default:
      return num;
  }
}

export async function getImageSize(
  image: string,
): Promise<{ bytes: number; mb: number; mib: number }> {
  const out = await dockerOutput([
    "image",
    "inspect",
    "--format",
    "{{.Size}}",
    image,
  ]);
  const bytes = Number.parseInt(out.trim(), 10);
  if (!Number.isFinite(bytes)) {
    throw new Error(`Could not parse image size for ${image}: ${out}`);
  }
  return {
    bytes,
    mb: Number((bytes / 1_000_000).toFixed(2)),
    mib: Number((bytes / (1024 * 1024)).toFixed(2)),
  };
}

export async function imageExists(image: string): Promise<boolean> {
  const res = await runCmd(["docker", "image", "inspect", image]);
  return res.code === 0;
}

export async function buildAppImage(
  dockerfile: string,
  buildContext: string,
  tag: string,
  opts: { noCache?: boolean; inherit?: boolean } = {},
): Promise<number> {
  const dfPath = resolve(REPO_ROOT, dockerfile);
  const ctxPath = resolve(REPO_ROOT, buildContext);
  const args = ["docker", "build", "-f", dfPath, "-t", tag];
  if (opts.noCache) args.push("--no-cache");
  args.push(ctxPath);
  const t0 = performance.now();
  const res = await runCmd(args, { inherit: opts.inherit ?? true });
  const elapsedMs = performance.now() - t0;
  if (res.code !== 0) {
    throw new Error(`Build failed for ${tag} (${dockerfile}): ${res.stderr}`);
  }
  return elapsedMs;
}

export async function buildK6Image(
  opts: { noCache?: boolean; inherit?: boolean } = {},
): Promise<void> {
  const tmpDir = await Deno.makeTempDir({ prefix: "k6-build-ctx-" });
  try {
    await Deno.mkdir(join(tmpDir, "docker"), { recursive: true });
    await Deno.mkdir(join(tmpDir, "k6"), { recursive: true });
    await Deno.mkdir(join(tmpDir, "extended", "k6"), { recursive: true });
    await Deno.copyFile(
      resolve(REPO_ROOT, "docker/Dockerfile.k6"),
      join(tmpDir, "docker/Dockerfile.k6"),
    );
    await Deno.copyFile(
      resolve(REPO_ROOT, "docker/run-k6.sh"),
      join(tmpDir, "docker/run-k6.sh"),
    );
    await Deno.copyFile(
      resolve(REPO_ROOT, "k6/benchmark.js"),
      join(tmpDir, "k6/benchmark.js"),
    );
    await Deno.copyFile(
      resolve(REPO_ROOT, "extended/k6/benchmark-ceiling.js"),
      join(tmpDir, "extended/k6/benchmark-ceiling.js"),
    );
    await Deno.copyFile(
      resolve(REPO_ROOT, "extended/k6/benchmark-smoke.js"),
      join(tmpDir, "extended/k6/benchmark-smoke.js"),
    );
    const args = [
      "docker",
      "build",
      "-f",
      join(tmpDir, "docker/Dockerfile.k6"),
      "-t",
      "chirper-k6:latest",
    ];
    if (opts.noCache) args.push("--no-cache");
    args.push(tmpDir);
    const res = await runCmd(args, { inherit: opts.inherit ?? true });
    if (res.code !== 0) {
      throw new Error(`k6 image build failed: ${res.stderr}`);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

export async function waitForDb(
  container: string,
  dbKind: "mysql" | "postgres",
  password: string,
  dbName: string,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutiveTcpOk = 0;
  while (Date.now() < deadline) {
    const cmd = dbKind === "mysql"
      ? [
        "docker",
        "exec",
        container,
        "mysql",
        "--protocol=TCP",
        "-h",
        "127.0.0.1",
        "-P",
        "3306",
        "-uroot",
        `-p${password}`,
        "-e",
        "SELECT 1;",
        dbName,
      ]
      : [
        "docker",
        "exec",
        container,
        "psql",
        "-h",
        "127.0.0.1",
        "-p",
        "5432",
        "-U",
        "postgres",
        "-d",
        dbName,
        "-tAc",
        "SELECT 1;",
      ];
    const res = await runCmd(cmd);
    const ok = res.code === 0 &&
      (dbKind === "mysql" || res.stdout.trim() === "1");
    if (ok) {
      consecutiveTcpOk++;
      if (consecutiveTcpOk >= 2) return;
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    consecutiveTcpOk = 0;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `Timed out waiting for ${dbKind} container ${container} to become ready over TCP`,
  );
}

export async function queryScalarCount(
  container: string,
  dbKind: "mysql" | "postgres",
  password: string,
  dbName: string,
  table: string,
): Promise<number> {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(`Invalid table name: ${table}`);
  }
  const sql = `SELECT COUNT(*) FROM ${table};`;
  const cmd = dbKind === "mysql"
    ? [
      "docker",
      "exec",
      container,
      "mysql",
      "-N",
      "-B",
      "-uroot",
      `-p${password}`,
      dbName,
      "-e",
      sql,
    ]
    : [
      "docker",
      "exec",
      container,
      "psql",
      "-U",
      "postgres",
      "-d",
      dbName,
      "-tAc",
      sql,
    ];
  const res = await runCmd(cmd);
  if (res.code !== 0) {
    throw new Error(
      `Failed querying ${table}: ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  const n = Number.parseInt(res.stdout.trim(), 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Non-numeric count from ${table}: ${res.stdout}`);
  }
  return n;
}

export async function verifySeedData(
  container: string,
  dbKind: "mysql" | "postgres",
  password: string,
  dbName: string,
  authorsTable: string,
  chirpsTable: string,
): Promise<{ authors: number; chirps: number }> {
  const authors = await queryScalarCount(
    container,
    dbKind,
    password,
    dbName,
    authorsTable,
  );
  const chirps = await queryScalarCount(
    container,
    dbKind,
    password,
    dbName,
    chirpsTable,
  );
  if (authors !== 10 || chirps !== 200) {
    throw new Error(
      `Seed verification failed: expected 10 ${authorsTable} and 200 ${chirpsTable}, got ${authors} and ${chirps}`,
    );
  }
  return { authors, chirps };
}

export async function removeContainers(names: string[]): Promise<void> {
  if (names.length === 0) return;
  await runCmd(["docker", "rm", "-f", ...names]);
}

export async function removeNetwork(name: string): Promise<void> {
  await runCmd(["docker", "network", "rm", name]);
}

export async function removeVolume(name: string): Promise<void> {
  await runCmd(["docker", "volume", "rm", "-f", name]);
}
