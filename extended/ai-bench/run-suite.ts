/**
 * Paired black-box harness runner for `extended/ai-bench/`.
 * Boots a completed lane service, runs pre-restart frozen probes, cleanly stops
 * and restarts the service with identical DATA_DIR & PORT, runs post-restart
 * persistence probes, and counts SLOC.
 *
 * Usage:
 *   deno run -A extended/ai-bench/run-suite.ts --dir /tmp/ai-bench-netscript --port 8091 --data-dir /tmp/ai-bench-netscript/data
 */

import { parseArgs } from "jsr:@std/cli@1/parse-args";
import { join, resolve } from "jsr:@std/path@1";

interface Manifest {
  framework: string;
  startCmd: string[];
  checkCmd?: string[];
  iterationsToGreen?: number;
  notes?: string;
}

async function waitUp(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/up`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/up == 200`);
}

async function countSloc(dir: string): Promise<{ files: number; sloc: number }> {
  let files = 0;
  let sloc = 0;
  const skip = new Set([
    "node_modules",
    "target",
    ".git",
    ".encore",
    "data",
    ".netscript",
    ".generated",
    ".agents",
    ".claude",
    ".llm",
    ".vscode",
    ".github",
    ".laravel-rust-docs",
    "dist",
    "build",
  ]);
  const exts = new Set([".ts", ".tsx", ".rs", ".sql", ".prisma", ".json", ".toml"]);

  async function walk(cur: string) {
    for await (const entry of Deno.readDir(cur)) {
      if (skip.has(entry.name)) continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory) {
        await walk(full);
      } else if (entry.isFile) {
        const dot = entry.name.lastIndexOf(".");
        const ext = dot >= 0 ? entry.name.slice(dot) : "";
        if (
          !exts.has(ext) ||
          entry.name === "deno.lock" ||
          entry.name === "Cargo.lock" ||
          entry.name === "package-lock.json" ||
          entry.name === "bench-manifest.json"
        ) {
          continue;
        }
        files++;
        const txt = await Deno.readTextFile(full);
        for (const line of txt.split("\n")) {
          if (line.trim().length > 0) sloc++;
        }
      }
    }
  }

  await walk(dir);
  return { files, sloc };
}

async function countAuthoredDelta(
  dir: string,
): Promise<{ authoredFiles: number; authoredSloc: number; modifiedFiles: string[] }> {
  const statusOut = await new Deno.Command("git", {
    args: ["status", "--porcelain", "-uall"],
    cwd: dir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!statusOut.success) {
    return { authoredFiles: 0, authoredSloc: 0, modifiedFiles: [] };
  }
  const ignoreRe =
    /(^|\/)(node_modules|target|data|\.git|\.encore|\.netscript|\.generated|\.agents|\.claude|\.llm|\.vscode|\.github|\.laravel-rust-docs|dist|build)(\/|$)|(^|\/)(deno\.lock|Cargo\.lock|package-lock\.json|bench-manifest\.json|rust-dind\.sh)$|\.db(-wal|-shm)?$/;
  const trackedExts = new Set([".ts", ".tsx", ".rs", ".sql", ".prisma", ".json", ".toml"]);
  const raw = new TextDecoder().decode(statusOut.stdout);
  const paths = new Set<string>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const p = line.slice(3).trim().replace(/^"|"$/g, "");
    const finalPath = p.includes(" -> ") ? p.split(" -> ").pop()! : p;
    if (ignoreRe.test(finalPath)) continue;
    const dot = finalPath.lastIndexOf(".");
    const ext = dot >= 0 ? finalPath.slice(dot) : "";
    if (!trackedExts.has(ext)) continue;
    paths.add(finalPath);
  }

  let authoredSloc = 0;
  for (const rel of paths) {
    try {
      const txt = await Deno.readTextFile(join(dir, rel));
      for (const line of txt.split("\n")) {
        if (line.trim().length > 0) authoredSloc++;
      }
    } catch {
      // deleted file
    }
  }
  return {
    authoredFiles: paths.size,
    authoredSloc,
    modifiedFiles: [...paths].sort(),
  };
}

function spawnServer(
  cwd: string,
  cmd: string[],
  env: Record<string, string>,
): Deno.ChildProcess {
  return new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd,
    env: { ...Deno.env.toObject(), ...env },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
}

async function stopServer(child: Deno.ChildProcess): Promise<void> {
  try {
    child.kill("SIGTERM");
  } catch {
    // already exited
  }
  await Promise.race([
    child.status,
    new Promise((r) => setTimeout(r, 5_000)),
  ]);
  try {
    await child.stdout.cancel();
  } catch { /* ignore */ }
  try {
    await child.stderr.cancel();
  } catch { /* ignore */ }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["dir", "port", "host", "data-dir", "token"],
  });
  const dir = resolve(args.dir ?? ".");
  const port = args.port ?? "8091";
  const host = args.host ?? "127.0.0.1";
  const dataDir = resolve(args["data-dir"] ?? join(dir, "data"));
  const token = args.token ?? "bench-secret-token";
  await Deno.mkdir(dataDir, { recursive: true });

  const manifest: Manifest = JSON.parse(
    await Deno.readTextFile(join(dir, "bench-manifest.json")),
  );
  const baseUrl = `http://${host}:${port}`;
  const env = {
    PORT: port,
    DATA_DIR: dataDir,
    CHIRPER_API_TOKEN: token,
  };

  let proc = spawnServer(dir, manifest.startCmd, env);
  let preResult: {
    results: Array<{ id: string; passed: boolean; detail: string }>;
    createdId: number | null;
    createdText: string;
  };
  let postResults: Array<{ id: string; passed: boolean; detail: string }> = [];

  try {
    await waitUp(baseUrl);
    const suitePath = resolve("extended/ai-bench/frozen-suite.ts");
    const preCmd = await new Deno.Command("deno", {
      args: [
        "run",
        "-A",
        suitePath,
        "--base-url",
        baseUrl,
        "--token",
        token,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    preResult = JSON.parse(new TextDecoder().decode(preCmd.stdout));
  } finally {
    await stopServer(proc);
  }

  if (preResult.createdId !== null) {
    proc = spawnServer(dir, manifest.startCmd, env);
    try {
      await waitUp(baseUrl);
      const suitePath = resolve("extended/ai-bench/frozen-suite.ts");
      const postCmd = await new Deno.Command("deno", {
        args: [
          "run",
          "-A",
          suitePath,
          "--base-url",
          baseUrl,
          "--after-restart",
          "--created-id",
          String(preResult.createdId),
          "--expected-text",
          preResult.createdText,
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
      const parsed = JSON.parse(new TextDecoder().decode(postCmd.stdout));
      postResults = parsed.results ?? [];
    } finally {
      await stopServer(proc);
    }
  } else {
    postResults = [{
      id: "restart-persistence",
      passed: false,
      detail: "Skipped: pre-restart POST create failed",
    }];
  }

  const allResults = [...preResult.results, ...postResults];
  const passed = allResults.filter((r) => r.passed).length;
  const total = allResults.length;
  const codeStats = await countSloc(dir);
  const authoredStats = await countAuthoredDelta(dir);

  console.log(JSON.stringify({
    framework: manifest.framework,
    manifest,
    passed,
    total,
    testPassRate: Number((passed / total).toFixed(4)),
    ...codeStats,
    ...authoredStats,
    probes: allResults,
  }, null, 2));
}
