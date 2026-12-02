import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      out[a.slice(2)] = argv[++i];
    } else {
      out[a.slice(2)] = "true";
    }
  }
  return out;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function launchChromium(port, prefix = "lh-chrome-") {
  const chromePath = process.env.CHROME_PATH || "/usr/bin/chromium";
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-extensions",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: true },
  );

  let stderrTail = "";
  proc.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });

  const deadline = Date.now() + 20_000;
  let wsUrl = "";
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Chromium exited prematurely (${proc.exitCode}): ${stderrTail}`,
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const meta = await res.json();
        if (meta?.webSocketDebuggerUrl) {
          wsUrl = meta.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // retry
    }
    await sleep(150);
  }
  if (!wsUrl) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    throw new Error(
      `Timed out waiting for Chromium CDP on port ${port}: ${stderrTail}`,
    );
  }

  return {
    port,
    wsUrl,
    userDataDir,
    async close() {
      if (proc.pid) {
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }
      await Promise.race([
        new Promise((resolve) => proc.once("exit", resolve)),
        sleep(2000),
      ]);
      if (proc.pid) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          try {
            if (proc.exitCode === null) proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      await sleep(100);
      try {
        fs.rmSync(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      } catch {
        // ignore temp profile cleanup race inside container
      }
    },
  };
}
