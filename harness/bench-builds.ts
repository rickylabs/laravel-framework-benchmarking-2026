import { parseArgs } from "jsr:@std/cli@1/parse-args";
import { exists } from "jsr:@std/fs@1/exists";
import { join, resolve } from "jsr:@std/path@1";
import { getAppSpec, loadApps, REPO_ROOT, resolveAppIds } from "./apps.ts";
import { percentile } from "./analyze.ts";
import {
  buildAppImage,
  getImageSize,
  removeContainers,
  runCmd,
} from "./docker.ts";

export interface ColdDockerBuildResult {
  app: string;
  trials: number;
  buildMs: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
  imageSizeMB: number;
  imageSizeMiB: number;
}

export interface IncrementalPairResult {
  app: string;
  trials: number;
  cleanMs: number[];
  incrementalMs: number[];
  cleanSummary: { medianMs: number; minMs: number; maxMs: number };
  incrementalSummary: { medianMs: number; minMs: number; maxMs: number };
}

export interface EditLoopResult {
  app: string;
  command: string;
  trials: number;
  iterMs: number[];
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
}

function summarizeMs(vals: number[]) {
  const s = [...vals].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    medianMs: Number(percentile(s, 50)!.toFixed(1)),
    p50Ms: Number(percentile(s, 50)!.toFixed(1)),
    p95Ms: Number(percentile(s, 95)!.toFixed(1)),
    minMs: Number(s[0].toFixed(1)),
    maxMs: Number(s[s.length - 1].toFixed(1)),
    meanMs: Number(mean.toFixed(1)),
  };
}

export async function benchColdDockerBuilds(
  appIds: string[],
  trials: number,
): Promise<ColdDockerBuildResult[]> {
  const results: ColdDockerBuildResult[] = [];
  for (const appId of appIds) {
    const spec = await getAppSpec(appId);
    const timings: number[] = [];
    for (let i = 1; i <= trials; i++) {
      console.log(`[builds:cold-docker] ${appId} trial ${i}/${trials}...`);
      const ms = await buildAppImage(
        spec.dockerfile,
        spec.buildContext,
        spec.image,
        {
          noCache: true,
          inherit: true,
        },
      );
      timings.push(Number(ms.toFixed(1)));
    }
    const size = await getImageSize(spec.image);
    const s = summarizeMs(timings);
    results.push({
      app: appId,
      trials,
      buildMs: timings,
      medianMs: s.medianMs,
      minMs: s.minMs,
      maxMs: s.maxMs,
      imageSizeMB: size.mb,
      imageSizeMiB: size.mib,
    });
  }
  return results;
}

async function extractGitRevisionDir(
  rev: string,
  subdir: string,
  destDir: string,
): Promise<void> {
  await Deno.mkdir(destDir, { recursive: true });
  const cmd = new Deno.Command("sh", {
    args: [
      "-c",
      `git -C "${REPO_ROOT}" archive "${rev}" "${subdir}" | tar -x -C "${destDir}"`,
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const out = await cmd.output();
  if (out.code !== 0) {
    throw new Error(
      `git archive ${rev}:${subdir} failed: ${
        new TextDecoder().decode(out.stderr)
      }`,
    );
  }
}

interface IncrementalSpec {
  image: string;
  source: "incremental-branch" | "local";
  prepareCmd: string;
  cleanCmd: string;
  buildCmd: string;
  editedFile: string;
  localFooPatch?: {
    targetSubstr: string;
    replacement: string;
  };
}

const INCREMENTAL_SPECS: Record<string, IncrementalSpec> = {
  "beego-go": {
    image: "mirror.gcr.io/library/golang:1.26-bookworm",
    source: "incremental-branch",
    prepareCmd: "go mod download",
    cleanCmd: "rm -f app && go clean -cache",
    buildCmd: "go build -mod=readonly -o app .",
    editedFile: "routers/router.go",
  },
  rocket: {
    image: "mirror.gcr.io/library/rust:1.99.1-bookworm",
    source: "incremental-branch",
    prepareCmd: "cargo fetch --locked",
    cleanCmd: "rm -rf target",
    buildCmd: "cargo build --offline --locked --bin chirper-rocket",
    editedFile: "src/lib.rs",
  },
  "laravel-rust": {
    image: "mirror.gcr.io/library/rust:1.99.1-bookworm",
    source: "incremental-branch",
    prepareCmd: "cargo fetch --locked",
    cleanCmd: "rm -rf target",
    buildCmd: "cargo build --offline --locked",
    editedFile: "src/app.rs",
  },
  "java-spring": {
    image: "maven:3.9-eclipse-temurin-21",
    source: "local",
    prepareCmd:
      "mvn -B -q dependency:go-offline >&2 && mvn -B -q package -DskipTests >/dev/null 2>&1",
    cleanCmd: "rm -rf target",
    buildCmd: "mvn -B -q -o package -DskipTests",
    editedFile: "src/main/java/com/chirper/controller/ChirpController.java",
    localFooPatch: {
      targetSubstr: "}",
      replacement:
        '  @GetMapping("/foo")\n  public ResponseEntity<String> foo() {\n    return ResponseEntity.ok("ok");\n  }\n}\n',
    },
  },
  "dotnet-aspnet": {
    image: "mcr.microsoft.com/dotnet/sdk:9.0",
    source: "local",
    prepareCmd:
      "dotnet restore ChirperApi.csproj >/dev/null 2>&1 && dotnet build ChirperApi.csproj -c Release --no-restore >/dev/null 2>&1",
    cleanCmd:
      "rm -rf bin obj && dotnet restore ChirperApi.csproj --source /root/.nuget/packages >/dev/null 2>&1",
    buildCmd: "dotnet build ChirperApi.csproj -c Release --no-restore",
    editedFile: "Controllers/ChirpsController.cs",
    localFooPatch: {
      targetSubstr: "}",
      replacement:
        '  [HttpGet("/foo")]\n  public ContentResult Foo() => Content("ok", "text/plain");\n}\n',
    },
  },
  nestjs: {
    image: "public.ecr.aws/docker/library/node:22-bookworm-slim",
    source: "local",
    prepareCmd: "true",
    cleanCmd: "rm -rf dist tsconfig.tsbuildinfo",
    buildCmd: "./node_modules/.bin/nest build",
    editedFile: "src/health.controller.ts",
    localFooPatch: {
      targetSubstr: "}",
      replacement:
        '  @Get("foo")\n  foo(): { status: string } {\n    return { status: "ok" };\n  }\n}\n',
    },
  },
};

function applyLastOccurrencePatch(
  text: string,
  targetSubstr: string,
  replacement: string,
): string {
  const idx = text.lastIndexOf(targetSubstr);
  if (idx === -1) {
    throw new Error(`Patch target '${targetSubstr}' not found`);
  }
  return text.slice(0, idx) + replacement +
    text.slice(idx + targetSubstr.length);
}

export async function benchIncrementalBuilds(
  appIds: string[],
  trials: number,
): Promise<IncrementalPairResult[]> {
  const supported = appIds.filter((id) => id in INCREMENTAL_SPECS);
  const results: IncrementalPairResult[] = [];

  for (const appId of supported) {
    const spec = INCREMENTAL_SPECS[appId];
    const contName = `bench-inc-${appId}-${Date.now().toString(36)}`;
    const tmpRoot = await Deno.makeTempDir({ prefix: `inc-${appId}-` });
    try {
      console.log(
        `[builds:incremental] Starting pinned toolchain container ${contName} (${spec.image})`,
      );
      const startRes = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        contName,
        "--entrypoint",
        "sh",
        "--cpus=4.0",
        "--cpuset-cpus=4,5,12,13",
        "--memory=8g",
        "--memory-swap=8g",
        spec.image,
        "-c",
        "sleep 3600",
      ]);
      if (startRes.code !== 0) {
        throw new Error(
          `Failed starting incremental container: ${startRes.stderr}`,
        );
      }

      await runCmd(["docker", "exec", contName, "mkdir", "-p", "/work"]);
      if (spec.source === "incremental-branch") {
        await extractGitRevisionDir(
          "incremental-builds^",
          appId,
          join(tmpRoot, "base"),
        );
        await extractGitRevisionDir(
          "incremental-builds",
          appId,
          join(tmpRoot, "edited"),
        );
        const cp1 = await runCmd([
          "docker",
          "cp",
          join(tmpRoot, "base", appId),
          `${contName}:/work/base`,
        ]);
        const cp2 = await runCmd([
          "docker",
          "cp",
          join(tmpRoot, "edited", appId),
          `${contName}:/work/edited`,
        ]);
        if (cp1.code !== 0 || cp2.code !== 0) {
          throw new Error(`Failed copying repo revisions into ${contName}`);
        }
      } else {
        const srcRoot = resolve(REPO_ROOT, appId);
        const cp1 = await runCmd([
          "docker",
          "cp",
          srcRoot,
          `${contName}:/work/base`,
        ]);
        if (cp1.code !== 0) {
          throw new Error(
            `Failed copying ${appId} into ${contName}: ${cp1.stderr}`,
          );
        }
        const cloneRes = await runCmd([
          "docker",
          "exec",
          contName,
          "sh",
          "-c",
          "rm -rf /work/base/target /work/base/bin /work/base/obj /work/base/dist /work/base/.next && cp -a /work/base /work/edited",
        ]);
        if (cloneRes.code !== 0) {
          throw new Error(
            `Failed cloning /work/edited in ${contName}: ${cloneRes.stderr}`,
          );
        }
        if (spec.localFooPatch) {
          const orig = await Deno.readTextFile(join(srcRoot, spec.editedFile));
          const patched = applyLastOccurrencePatch(
            orig,
            spec.localFooPatch.targetSubstr,
            spec.localFooPatch.replacement,
          );
          const patchedHostPath = join(tmpRoot, "patched-file");
          await Deno.writeTextFile(patchedHostPath, patched);
          const cpEdit = await runCmd([
            "docker",
            "cp",
            patchedHostPath,
            `${contName}:/work/edited/${spec.editedFile}`,
          ]);
          if (cpEdit.code !== 0) {
            throw new Error(
              `Failed copying patched file into ${contName}: ${cpEdit.stderr}`,
            );
          }
        }
      }

      const script = `
        set -eu
        rm -rf /work/run && cp -a /work/base /work/run
        cd /work/run
        ${spec.prepareCmd} >&2
        log=$(mktemp)
        trap 'rm -f "$log"' EXIT
        for i in $(seq 1 ${trials}); do
          cp "/work/base/${spec.editedFile}" "/work/run/${spec.editedFile}"
          ${spec.cleanCmd}
          t0=$(date +%s%N)
          if ! ${spec.buildCmd} >"$log" 2>&1; then cat "$log" >&2; exit 1; fi
          t1=$(date +%s%N)
          clean_ns=$((t1 - t0))

          cp "/work/edited/${spec.editedFile}" "/work/run/${spec.editedFile}"
          t2=$(date +%s%N)
          if ! ${spec.buildCmd} >"$log" 2>&1; then cat "$log" >&2; exit 1; fi
          t3=$(date +%s%N)
          inc_ns=$((t3 - t2))

          printf '%s,%s\n' "$clean_ns" "$inc_ns"
        done
      `;
      console.log(
        `[builds:incremental] Running ${trials} clean/incremental pairs for ${appId}...`,
      );
      const execRes = await runCmd([
        "docker",
        "exec",
        contName,
        "bash",
        "-c",
        script,
      ]);
      if (execRes.code !== 0) {
        throw new Error(
          `Incremental timing failed for ${appId}: ${execRes.stderr}\n${execRes.stdout}`,
        );
      }

      const cleanMs: number[] = [];
      const incrementalMs: number[] = [];
      for (const line of execRes.stdout.trim().split("\n")) {
        const [c, inc] = line.split(",").map((x) => Number(x) / 1_000_000);
        if (Number.isFinite(c) && Number.isFinite(inc)) {
          cleanMs.push(Number(c.toFixed(1)));
          incrementalMs.push(Number(inc.toFixed(1)));
        }
      }
      const cSum = summarizeMs(cleanMs);
      const iSum = summarizeMs(incrementalMs);
      results.push({
        app: appId,
        trials: cleanMs.length,
        cleanMs,
        incrementalMs,
        cleanSummary: {
          medianMs: cSum.medianMs,
          minMs: cSum.minMs,
          maxMs: cSum.maxMs,
        },
        incrementalSummary: {
          medianMs: iSum.medianMs,
          minMs: iSum.minMs,
          maxMs: iSum.maxMs,
        },
      });
    } finally {
      await removeContainers([contName]);
      await Deno.remove(tmpRoot, { recursive: true }).catch(() => {});
    }
  }
  return results;
}

interface EditLoopSpec {
  image: string;
  needsHostSrcCopy?: boolean;
  prepareInside: string;
  editTarget: string;
  checkCmd: string;
  commentPrefix: string;
}

function getEditLoopSpec(appId: string): EditLoopSpec | null {
  switch (appId) {
    case "laravel-rust":
      return {
        image: "mirror.gcr.io/library/rust:1.99.1-bookworm",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && cargo fetch --locked >&2 && cargo check --offline --locked >/dev/null 2>&1",
        editTarget: "/work/app/src/app.rs",
        checkCmd: "cargo check --offline --locked",
        commentPrefix: "//",
      };
    case "rocket":
      return {
        image: "mirror.gcr.io/library/rust:1.99.1-bookworm",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && cargo fetch --locked >&2 && cargo check --offline --locked --bin chirper-rocket >/dev/null 2>&1",
        editTarget: "/work/app/src/lib.rs",
        checkCmd: "cargo check --offline --locked --bin chirper-rocket",
        commentPrefix: "//",
      };
    case "beego-go":
      return {
        image: "chirper-beego-go:latest",
        prepareInside:
          "cp -a /app /work/app && cd /work/app && go build -mod=readonly -o app . >/dev/null 2>&1",
        editTarget: "/work/app/controllers/chirps.go",
        checkCmd: "go build -mod=readonly -o app .",
        commentPrefix: "//",
      };
    case "laravel-php":
      return {
        image: "chirper-laravel-php:latest",
        prepareInside:
          "cp -a /app /work/app && cd /work/app && php artisan route:cache >/dev/null 2>&1",
        editTarget: "/work/app/app/Http/Controllers/ChirpController.php",
        checkCmd:
          "php -l app/Http/Controllers/ChirpController.php >/dev/null && php artisan route:cache >/dev/null",
        commentPrefix: "//",
      };
    case "django-drf":
      return {
        image: "chirper-django-drf:latest",
        prepareInside:
          "cp -a /app /work/app && cd /work/app && SECRET_KEY=check-key python manage.py check >/dev/null 2>&1",
        editTarget: "/work/app/chirps/views.py",
        checkCmd:
          "SECRET_KEY=check-key sh -c 'python -m py_compile chirps/views.py && python manage.py check >/dev/null'",
        commentPrefix: "#",
      };
    case "rails":
      return {
        image: "chirper-rails:latest",
        prepareInside:
          "cp -a /app /work/app && cd /work/app && SECRET_KEY_BASE=check-key bundle exec bin/rails zeitwerk:check >/dev/null 2>&1",
        editTarget: "/work/app/app/controllers/api/v1/chirps_controller.rb",
        checkCmd:
          "SECRET_KEY_BASE=check-key sh -c 'ruby -c app/controllers/api/v1/chirps_controller.rb >/dev/null && bundle exec bin/rails zeitwerk:check >/dev/null 2>&1'",
        commentPrefix: "#",
      };
    case "netscript-deno":
      return {
        image: "chirper-netscript-deno:latest",
        prepareInside:
          "cp -a /app /work/app && cd /work/app && deno check services/chirps/src/main.mysql.ts >/dev/null 2>&1",
        editTarget: "/work/app/services/chirps/src/server.ts",
        checkCmd: "deno check services/chirps/src/main.mysql.ts",
        commentPrefix: "//",
      };
    case "encore-ts":
      return {
        image: "public.ecr.aws/docker/library/node:22-bookworm-slim",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && ./node_modules/.bin/tsc --noEmit >/dev/null 2>&1",
        editTarget: "/work/app/chirps/chirps.ts",
        checkCmd: "./node_modules/.bin/tsc --noEmit",
        commentPrefix: "//",
      };
    case "nestjs":
      return {
        image: "public.ecr.aws/docker/library/node:22-bookworm-slim",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && ./node_modules/.bin/tsc --noEmit >/dev/null 2>&1",
        editTarget: "/work/app/src/chirps/chirps.controller.ts",
        checkCmd: "./node_modules/.bin/tsc --noEmit",
        commentPrefix: "//",
      };
    case "nextjs":
      return {
        image: "public.ecr.aws/docker/library/node:22-bookworm-slim",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && ./node_modules/.bin/prisma generate >/dev/null 2>&1 && ./node_modules/.bin/tsc --noEmit >/dev/null 2>&1",
        editTarget: "/work/app/src/app/api/v1/chirps/route.ts",
        checkCmd: "./node_modules/.bin/tsc --noEmit",
        commentPrefix: "//",
      };
    case "java-spring":
      return {
        image: "maven:3.9-eclipse-temurin-21",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && mvn -B -q dependency:go-offline >&2 && mvn -B -q package -DskipTests >/dev/null 2>&1",
        editTarget:
          "/work/app/src/main/java/com/chirper/controller/ChirpController.java",
        checkCmd: "mvn -B -q -o compile >/dev/null 2>&1",
        commentPrefix: "//",
      };
    case "dotnet-aspnet":
      return {
        image: "mcr.microsoft.com/dotnet/sdk:9.0",
        needsHostSrcCopy: true,
        prepareInside:
          "cp -a /src /work/app && cd /work/app && dotnet restore ChirperApi.csproj >/dev/null 2>&1 && dotnet build ChirperApi.csproj -c Release --no-restore >/dev/null 2>&1",
        editTarget: "/work/app/Controllers/ChirpsController.cs",
        checkCmd:
          "dotnet build ChirperApi.csproj -c Release --no-restore >/dev/null 2>&1",
        commentPrefix: "//",
      };
    default:
      return null;
  }
}

export async function benchEditLoops(
  appIds: string[],
  trials: number,
): Promise<EditLoopResult[]> {
  const results: EditLoopResult[] = [];
  for (const appId of appIds) {
    const spec = getEditLoopSpec(appId);
    if (!spec) continue;
    const appSpec = await getAppSpec(appId);
    const contName = `bench-edit-${appId}-${Date.now().toString(36)}`;

    try {
      console.log(
        `[builds:edit-loop] Starting warm check container for ${appId} (${spec.image})`,
      );
      const runRes = await runCmd([
        "docker",
        "run",
        "-d",
        "--name",
        contName,
        "--entrypoint",
        "sh",
        "--cpus=4.0",
        "--cpuset-cpus=4,5,12,13",
        "--memory=8g",
        "--memory-swap=8g",
        spec.image,
        "-c",
        "sleep 3600",
      ]);
      if (runRes.code !== 0) {
        throw new Error(
          `Failed starting edit-loop container for ${appId}: ${runRes.stderr}`,
        );
      }

      if (spec.needsHostSrcCopy) {
        const cp = await runCmd([
          "docker",
          "cp",
          resolve(REPO_ROOT, appSpec.buildContext),
          `${contName}:/src`,
        ]);
        if (cp.code !== 0) {
          throw new Error(`docker cp failed for ${appId}: ${cp.stderr}`);
        }
      }

      // Inspect netscript-deno / encore-ts paths dynamically if needed
      let actualEditTarget = spec.editTarget;
      let actualCheckCmd = spec.checkCmd;
      let actualPrepare = spec.prepareInside;
      if (appId === "netscript-deno") {
        // Detect entrypoint ts file inside /app
        const probe = await runCmd([
          "docker",
          "exec",
          contName,
          "sh",
          "-c",
          "ls /app/services/*/src/main.mysql.ts /app/services/*/main.ts /app/src/main.ts /app/main.ts 2>/dev/null | head -n 1",
        ]);
        const found = probe.stdout.trim();
        if (found) {
          const rel = found.replace(/^\/app\//, "");
          const serverProbe = await runCmd([
            "docker",
            "exec",
            contName,
            "sh",
            "-c",
            "ls /app/services/*/src/server.ts 2>/dev/null | head -n 1",
          ]);
          const editRel = serverProbe.stdout.trim()
            ? serverProbe.stdout.trim().replace(/^\/app\//, "")
            : rel;
          actualEditTarget = `/work/app/${editRel}`;
          actualCheckCmd = `deno check ${rel}`;
          actualPrepare =
            `cp -a /app /work/app && cd /work/app && deno check ${rel} >/dev/null 2>&1`;
        }
      } else if (appId === "encore-ts") {
        const probe = await runCmd([
          "docker",
          "exec",
          contName,
          "sh",
          "-c",
          "ls /src/*/*.ts /src/*.ts 2>/dev/null | grep -v node_modules | head -n 1",
        ]);
        const found = probe.stdout.trim();
        if (found) {
          const rel = found.replace(/^\/src\//, "");
          actualEditTarget = `/work/app/${rel}`;
        }
      }

      const loopScript = `
        set -eu
        mkdir -p /work
        ${actualPrepare}
        cd /work/app
        cp "${actualEditTarget}" "${actualEditTarget}.orig"
        for i in $(seq 1 ${trials}); do
          cp "${actualEditTarget}.orig" "${actualEditTarget}"
          printf '\n${spec.commentPrefix} bench-edit-iter-%s\n' "$i" >> "${actualEditTarget}"
          t0=$(date +%s%N)
          ${actualCheckCmd}
          t1=$(date +%s%N)
          printf '%s\n' "$((t1 - t0))"
        done
      `;
      const execRes = await runCmd([
        "docker",
        "exec",
        contName,
        "sh",
        "-c",
        loopScript,
      ]);
      if (execRes.code !== 0) {
        throw new Error(
          `edit-loop failed for ${appId}: ${execRes.stderr}\n${execRes.stdout}`,
        );
      }
      const iterMs = execRes.stdout
        .trim()
        .split("\n")
        .map((s) => Number((Number(s.trim()) / 1_000_000).toFixed(1)))
        .filter((n) => Number.isFinite(n));
      const sum = summarizeMs(iterMs);
      results.push({
        app: appId,
        command: actualCheckCmd,
        trials: iterMs.length,
        iterMs,
        p50Ms: sum.p50Ms,
        p95Ms: sum.p95Ms,
        minMs: sum.minMs,
        maxMs: sum.maxMs,
        meanMs: sum.meanMs,
      });
      console.log(
        `[builds:edit-loop] ${appId} (${actualCheckCmd}): p50=${sum.p50Ms}ms p95=${sum.p95Ms}ms`,
      );
    } finally {
      await removeContainers([contName]);
    }
  }
  return results;
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: [
      "app",
      "apps",
      "mode",
      "docker-trials",
      "inc-trials",
      "edit-trials",
      "out",
    ],
    default: {
      mode: "all",
      "docker-trials": "1",
      "inc-trials": "5",
      "edit-trials": "10",
      out: "results/builds",
    },
  });

  const apps = await loadApps();
  const appArg = args.apps ?? args.app ?? "upstream";
  const appIds = resolveAppIds(appArg, apps);

  const outRoot = resolve(REPO_ROOT, args.out);
  await Deno.mkdir(outRoot, { recursive: true });
  const summaryPath = join(outRoot, "summary.json");
  let existing: {
    coldDocker?: Record<string, ColdDockerBuildResult>;
    incremental?: Record<string, IncrementalPairResult>;
    editLoop?: Record<string, EditLoopResult>;
  } = {};
  if (await exists(summaryPath)) {
    existing = JSON.parse(await Deno.readTextFile(summaryPath));
  }
  const coldDockerMap = existing.coldDocker ?? {};
  const incrementalMap = existing.incremental ?? {};
  const editLoopMap = existing.editLoop ?? {};

  const mode = args.mode;
  if (mode === "cold-docker" || mode === "all") {
    const res = await benchColdDockerBuilds(
      appIds,
      Number.parseInt(args["docker-trials"], 10),
    );
    for (const r of res) coldDockerMap[r.app] = r;
  }
  if (mode === "incremental" || mode === "all") {
    const res = await benchIncrementalBuilds(
      appIds,
      Number.parseInt(args["inc-trials"], 10),
    );
    for (const r of res) incrementalMap[r.app] = r;
  }
  if (mode === "edit-loop" || mode === "all") {
    const res = await benchEditLoops(
      appIds,
      Number.parseInt(args["edit-trials"], 10),
    );
    for (const r of res) editLoopMap[r.app] = r;
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    coldDocker: coldDockerMap,
    incremental: incrementalMap,
    editLoop: editLoopMap,
  };
  await Deno.writeTextFile(
    summaryPath,
    JSON.stringify(payload, null, 2) + "\n",
  );

  const lines: string[] = ["# Build & Iteration Timing Summary", ""];
  if (Object.keys(coldDockerMap).length > 0) {
    lines.push("## Cold Docker Builds (`--no-cache`)", "");
    lines.push(
      "| App | Trials | Median (s) | Min (s) | Max (s) | Image (MB) |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
    for (const r of Object.values(coldDockerMap)) {
      lines.push(
        `| ${r.app} | ${r.trials} | ${(r.medianMs / 1000).toFixed(2)} | ${
          (r.minMs / 1000).toFixed(2)
        } | ${(r.maxMs / 1000).toFixed(2)} | ${r.imageSizeMB.toFixed(1)} |`,
      );
    }
    lines.push("");
  }
  if (Object.keys(incrementalMap).length > 0) {
    lines.push("## Clean vs Incremental `GET /foo` Builds", "");
    lines.push(
      "| App | Pairs | Clean Median (s) | Incremental Median (s) | Speedup |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const r of Object.values(incrementalMap)) {
      const speedup = r.cleanSummary.medianMs /
        Math.max(1, r.incrementalSummary.medianMs);
      lines.push(
        `| ${r.app} | ${r.trials} | ${
          (r.cleanSummary.medianMs / 1000).toFixed(2)
        } | ${(r.incrementalSummary.medianMs / 1000).toFixed(2)} | ${
          speedup.toFixed(1)
        }x |`,
      );
    }
    lines.push("");
  }
  if (Object.keys(editLoopMap).length > 0) {
    lines.push("## Single-Iteration Edit -> Check/Compile Loop", "");
    lines.push(
      "| App | Command | Trials | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) |",
    );
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const r of Object.values(editLoopMap)) {
      lines.push(
        `| ${r.app} | \`${r.command}\` | ${r.trials} | ${r.p50Ms} | ${r.p95Ms} | ${r.minMs} | ${r.maxMs} |`,
      );
    }
    lines.push("");
  }

  const md = lines.join("\n");
  await Deno.writeTextFile(join(outRoot, "summary.md"), md);
  console.log(md);
}
