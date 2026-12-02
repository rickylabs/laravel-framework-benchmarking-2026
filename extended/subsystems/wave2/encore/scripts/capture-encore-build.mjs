import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

const [, , imageTag, configPath, outDir, appDirArg] = process.argv;
if (!imageTag || !configPath || !outDir) {
  console.error(
    "Usage: node capture-encore-build.mjs <imageTag> <configPath> <outDir> [appDir]",
  );
  process.exit(1);
}

const appDir = appDirArg ? path.resolve(appDirArg) : process.cwd();
const socketPath = "/var/run/docker.sock";
const tarPath = "/tmp/encore-image.tar";
const extractDir = "/tmp/encore-extract";

try {
  fs.unlinkSync(socketPath);
} catch {
  // Ignore if socket does not exist.
}
fs.rmSync(tarPath, { force: true });
fs.rmSync(extractDir, { recursive: true, force: true });
fs.mkdirSync(extractDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

const server = http.createServer((req, res) => {
  const url = req.url ?? "";
  if (url.includes("/images/load")) {
    const out = fs.createWriteStream(tarPath);
    req.pipe(out);
    out.on("finish", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ stream: `Loaded image: ${imageTag}\n` }) + "\n");
    });
    out.on("error", (err) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: String(err) }));
    });
    return;
  }

  if (url.endsWith("/_ping")) {
    res.writeHead(200, { "API-Version": "1.44" });
    res.end("OK");
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ message: "not found" }));
});

server.listen(socketPath, () => {
  const encoreBin = process.env.ENCORE_BIN || "/root/.encore/bin/encore";
  const maxAttempts = 3;

  const runEncore = (attempt) => {
    const child = spawn(
      encoreBin,
      [
        "build",
        "docker",
        imageTag,
        "--base",
        "scratch",
        "--config",
        configPath,
      ],
      { cwd: appDir, stdio: "inherit" },
    );

    child.on("exit", (code, signal) => {
      if (code !== 0) {
        if (attempt < maxAttempts) {
          console.warn(
            `encore build docker failed in ${appDir} (attempt ${attempt}/${maxAttempts}), retrying in 2s...`,
          );
          setTimeout(() => runEncore(attempt + 1), 2000);
          return;
        }
        server.close();
        console.error(
          `encore build docker failed in ${appDir} (code=${code}, signal=${signal})`,
        );
        process.exit(code ?? 1);
      }

      server.close();
      execFileSync("tar", ["-xf", tarPath, "-C", extractDir], {
        stdio: "inherit",
      });
      const manifest = JSON.parse(
        fs.readFileSync(path.join(extractDir, "manifest.json"), "utf8"),
      );
      const layers = manifest[0]?.Layers ?? [];
      if (layers.length === 0) {
        console.error("No layers found in captured Encore image tarball");
        process.exit(1);
      }

      for (const layer of layers) {
        execFileSync("tar", [
          "-xzf",
          path.join(extractDir, layer),
          "-C",
          outDir,
        ], {
          stdio: "inherit",
        });
      }

      const expectedRuntime = path.join(
        outDir,
        "encore/runtimes/js/encore-runtime.node",
      );
      const expectedEntry = path.join(
        outDir,
        "workspace/.encore/build/combined/combined/main.mjs",
      );
      if (!fs.existsSync(expectedRuntime) || !fs.existsSync(expectedEntry)) {
        console.error(
          `Missing expected Encore runtime or compiled entrypoint in ${outDir}`,
        );
        process.exit(1);
      }

      console.log(
        `Extracted ${layers.length} Encore image layers for ${appDir} into ${outDir}`,
      );
    });
  };

  runEncore(1);
});
