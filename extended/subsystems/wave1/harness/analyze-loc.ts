import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { dirname, join, relative, resolve } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../../harness/apps.ts";

export type ScaffoldingMode = "cli-scaffolded" | "standalone-packages";

export type ThreeBucketKind =
  | "hand_delta"
  | "cli_scaffolded"
  | "generated_and_locks"
  | "docs_misc";

export interface BaselineFileEntry {
  path: string;
  sha256: string;
  sloc: number;
  generatedOrLock: boolean;
  lineCounts: Record<string, number>;
}

export interface ScaffoldBaseline {
  schemaVersion: "1.0.0";
  capturedAt: string;
  rootDir: string;
  scaffoldingMode: ScaffoldingMode;
  cliCommandsUsed: string[];
  files: Record<string, BaselineFileEntry>;
}

export interface AnalyzedFileEntry {
  path: string;
  bucket: ThreeBucketKind;
  status:
    | "added"
    | "unmodified-scaffold"
    | "edited-scaffold"
    | "standalone"
    | "generated-or-lock"
    | "docs-misc";
  rawLines: number;
  sloc: number;
  handDeltaSloc: number;
  cliScaffoldedSloc: number;
  generatedAndLocksSloc: number;
  docsMiscSloc: number;
}

export interface ScopeLocSummary {
  handDeltaSloc: number;
  cliScaffoldedSloc: number;
  generatedAndLocksSloc: number;
  totalCommittedSloc: number;
}

export interface ActiveApiScopeSummary extends ScopeLocSummary {
  excludedUntouchedUiFiles: number;
  excludedUntouchedUiSloc: number;
}

export interface ThreeBucketLocReport {
  scaffoldingMode: ScaffoldingMode;
  cliCommandsUsed: string[];
  handDeltaSloc: number;
  cliScaffoldedSloc: number;
  generatedAndLocksSloc: number;
  totalCommittedSloc: number;
  docsMiscSloc: number;
  fullWorkspace: ScopeLocSummary;
  activeApiScope: ActiveApiScopeSummary;
  fileCount: number;
  byFile: AnalyzedFileEntry[];
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "bin",
  "obj",
  ".encore",
  ".next",
  ".turbo",
  ".swc",
  ".bundle",
  "coverage",
  "_fresh",
  ".deno",
  ".venv",
  "__pycache__",
  "vendor",
]);

const SKIP_FILES = new Set([
  "scaffold-baseline.json",
]);

const COMMENT_PREFIXES: Record<string, string[]> = {
  ".ts": ["//"],
  ".tsx": ["//"],
  ".mts": ["//"],
  ".js": ["//"],
  ".jsx": ["//"],
  ".mjs": ["//"],
  ".cjs": ["//"],
  ".rs": ["//"],
  ".go": ["//"],
  ".cs": ["//"],
  ".razor": ["//"],
  ".cshtml": ["//"],
  ".java": ["//"],
  ".sql": ["--"],
  ".prisma": ["//"],
  ".toml": ["#"],
  ".yml": ["#"],
  ".yaml": ["#"],
  ".sh": ["#"],
  ".conf": ["#"],
  ".properties": ["#"],
  ".py": ["#"],
  ".rb": ["#"],
  ".mod": ["//"],
};

const BLOCK_COMMENT_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".go",
  ".cs",
  ".razor",
  ".cshtml",
  ".java",
  ".sql",
  ".prisma",
]);

const DOC_MISC_NAMES = new Set([
  "NOTES.md",
  "README.md",
  ".gitignore",
  ".dockerignore",
  ".gitattributes",
  ".editorconfig",
]);

const GENERATED_OR_LOCK_NAMES = new Set([
  "deno.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "packages.lock.json",
  "uv.lock",
  "composer.lock",
  "tsconfig.tsbuildinfo",
  "next-env.d.ts",
  "openapi.json",
  "tokens.json",
]);

export function extractNormalizedCodeLines(path: string, text: string): {
  rawLines: number;
  codeLines: string[];
} {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const rawLines = lines.length;
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  const baseName = path.split("/").pop() ?? path;
  const isDockerfile = baseName === "Dockerfile" ||
    baseName.startsWith("Dockerfile.");
  const prefixes = isDockerfile ? ["#"] : (COMMENT_PREFIXES[ext] ?? []);
  const supportsBlock = BLOCK_COMMENT_EXTS.has(ext);
  const supportsXml = ext === ".xml" ||
    ext === ".csproj" ||
    ext === ".html" ||
    ext === ".htm" ||
    ext === ".svg" ||
    ext === ".cshtml" ||
    ext === ".razor" ||
    ext === ".erb";

  const codeLines: string[] = [];
  let inBlock = false;
  let inXml = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (supportsBlock) {
      if (inBlock) {
        if (trimmed.includes("*/")) inBlock = false;
        continue;
      }
      if (trimmed.startsWith("/*")) {
        if (!trimmed.slice(2).includes("*/")) inBlock = true;
        continue;
      }
    }

    if (supportsXml) {
      if (inXml) {
        if (trimmed.includes("-->")) inXml = false;
        continue;
      }
      if (trimmed.startsWith("<!--")) {
        if (!trimmed.slice(4).includes("-->")) inXml = true;
        continue;
      }
    }

    if (prefixes.some((p) => trimmed.startsWith(p))) continue;
    codeLines.push(trimmed);
  }

  return { rawLines, codeLines };
}

export function countLinesAndSloc(
  path: string,
  text: string,
): { rawLines: number; sloc: number; codeLines: string[] } {
  const { rawLines, codeLines } = extractNormalizedCodeLines(path, text);
  return { rawLines, sloc: codeLines.length, codeLines };
}

export function buildLineMultiset(lines: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of lines) {
    counts[line] = (counts[line] ?? 0) + 1;
  }
  return counts;
}

export function isDocsOrMiscPath(relPath: string): boolean {
  const name = relPath.split("/").pop() ?? relPath;
  return DOC_MISC_NAMES.has(name);
}

export function isGeneratedOrLockPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  const name = norm.split("/").pop() ?? norm;
  if (GENERATED_OR_LOCK_NAMES.has(name)) return true;
  if (
    norm.startsWith(".netscript/") ||
    norm.includes("/.netscript/") ||
    norm.startsWith(".generated/") ||
    norm.includes("/.generated/") ||
    norm.startsWith("generated/") ||
    norm.includes("/generated/") ||
    norm.startsWith("encore.gen/") ||
    norm.includes("/encore.gen/") ||
    norm.startsWith("generated-client/") ||
    norm.includes("/generated-client/") ||
    norm === "generated-client/openapi.json" ||
    norm.endsWith(".generated.ts")
  ) {
    return true;
  }
  return false;
}

export function isDefaultWebUiPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  return /(^|\/)apps\/[^/]+-web(\/|$)/.test(norm);
}

async function sha256Hex(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function collectFiles(
  dir: string,
  root: string,
  out: string[],
): Promise<void> {
  for await (const entry of Deno.readDir(dir)) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      await collectFiles(full, root, out);
    } else if (entry.isFile) {
      if (SKIP_FILES.has(entry.name)) continue;
      out.push(relative(root, full).replaceAll("\\", "/"));
    }
  }
}

export async function captureBaseline(
  dir: string,
  cliCommandsUsed: string[] = [],
  scaffoldingMode: ScaffoldingMode = "cli-scaffolded",
): Promise<ScaffoldBaseline> {
  const absDir = resolve(dir);
  const relFiles: string[] = [];
  await collectFiles(absDir, absDir, relFiles);
  relFiles.sort();

  const files: Record<string, BaselineFileEntry> = {};
  for (const rel of relFiles) {
    if (isDocsOrMiscPath(rel)) continue;
    const text = await Deno.readTextFile(join(absDir, rel));
    const { sloc, codeLines } = countLinesAndSloc(rel, text);
    const sha256 = await sha256Hex(text);
    const generatedOrLock = isGeneratedOrLockPath(rel);
    files[rel] = {
      path: rel,
      sha256,
      sloc,
      generatedOrLock,
      lineCounts: generatedOrLock ? {} : buildLineMultiset(codeLines),
    };
  }

  return {
    schemaVersion: "1.0.0",
    capturedAt: new Date().toISOString(),
    rootDir: absDir,
    scaffoldingMode,
    cliCommandsUsed,
    files,
  };
}

export async function analyzeDirectoryLoc(
  dir: string,
  options: {
    baseline?: ScaffoldBaseline | null;
    scaffoldingMode?: ScaffoldingMode;
    cliCommandsUsed?: string[];
    excludeUntouchedUi?: boolean;
  } = {},
): Promise<ThreeBucketLocReport> {
  const absDir = resolve(dir);
  const baseline = options.baseline ?? null;
  const scaffoldingMode: ScaffoldingMode = options.scaffoldingMode ??
    (baseline ? baseline.scaffoldingMode : "standalone-packages");
  const cliCommandsUsed =
    options.cliCommandsUsed && options.cliCommandsUsed.length > 0
      ? options.cliCommandsUsed
      : (baseline?.cliCommandsUsed ?? []);
  const excludeUntouchedUi = options.excludeUntouchedUi ?? true;

  const relFiles: string[] = [];
  await collectFiles(absDir, absDir, relFiles);
  relFiles.sort();

  const byFile: AnalyzedFileEntry[] = [];
  let handDeltaSloc = 0;
  let cliScaffoldedSloc = 0;
  let generatedAndLocksSloc = 0;
  let docsMiscSloc = 0;

  for (const rel of relFiles) {
    const text = await Deno.readTextFile(join(absDir, rel));
    const { rawLines, sloc, codeLines } = countLinesAndSloc(rel, text);

    if (isDocsOrMiscPath(rel)) {
      docsMiscSloc += sloc;
      byFile.push({
        path: rel,
        bucket: "docs_misc",
        status: "docs-misc",
        rawLines,
        sloc,
        handDeltaSloc: 0,
        cliScaffoldedSloc: 0,
        generatedAndLocksSloc: 0,
        docsMiscSloc: sloc,
      });
      continue;
    }

    if (isGeneratedOrLockPath(rel)) {
      generatedAndLocksSloc += sloc;
      byFile.push({
        path: rel,
        bucket: "generated_and_locks",
        status: "generated-or-lock",
        rawLines,
        sloc,
        handDeltaSloc: 0,
        cliScaffoldedSloc: 0,
        generatedAndLocksSloc: sloc,
        docsMiscSloc: 0,
      });
      continue;
    }

    if (!baseline || scaffoldingMode === "standalone-packages") {
      handDeltaSloc += sloc;
      byFile.push({
        path: rel,
        bucket: "hand_delta",
        status: "standalone",
        rawLines,
        sloc,
        handDeltaSloc: sloc,
        cliScaffoldedSloc: 0,
        generatedAndLocksSloc: 0,
        docsMiscSloc: 0,
      });
      continue;
    }

    const baseEntry = baseline.files[rel];
    if (!baseEntry || baseEntry.generatedOrLock) {
      handDeltaSloc += sloc;
      byFile.push({
        path: rel,
        bucket: "hand_delta",
        status: "added",
        rawLines,
        sloc,
        handDeltaSloc: sloc,
        cliScaffoldedSloc: 0,
        generatedAndLocksSloc: 0,
        docsMiscSloc: 0,
      });
      continue;
    }

    const sha256 = await sha256Hex(text);
    if (sha256 === baseEntry.sha256) {
      cliScaffoldedSloc += sloc;
      byFile.push({
        path: rel,
        bucket: "cli_scaffolded",
        status: "unmodified-scaffold",
        rawLines,
        sloc,
        handDeltaSloc: 0,
        cliScaffoldedSloc: sloc,
        generatedAndLocksSloc: 0,
        docsMiscSloc: 0,
      });
      continue;
    }

    // Edited scaffold file: intersect normalized line multisets cleanly.
    const currentCounts = buildLineMultiset(codeLines);
    let sharedLines = 0;
    for (const [line, curCount] of Object.entries(currentCounts)) {
      const baseCount = baseEntry.lineCounts[line] ?? 0;
      sharedLines += Math.min(curCount, baseCount);
    }
    const deltaLines = Math.max(0, sloc - sharedLines);
    handDeltaSloc += deltaLines;
    cliScaffoldedSloc += sharedLines;
    byFile.push({
      path: rel,
      bucket: deltaLines > 0 ? "hand_delta" : "cli_scaffolded",
      status: "edited-scaffold",
      rawLines,
      sloc,
      handDeltaSloc: deltaLines,
      cliScaffoldedSloc: sharedLines,
      generatedAndLocksSloc: 0,
      docsMiscSloc: 0,
    });
  }

  const totalCommittedSloc = handDeltaSloc + cliScaffoldedSloc +
    generatedAndLocksSloc;

  let apiHandDelta = 0;
  let apiCliScaffolded = 0;
  let apiGenerated = 0;
  let excludedUntouchedUiFiles = 0;
  let excludedUntouchedUiSloc = 0;

  for (const f of byFile) {
    if (
      excludeUntouchedUi &&
      isDefaultWebUiPath(f.path) &&
      f.handDeltaSloc === 0 &&
      f.bucket !== "docs_misc"
    ) {
      excludedUntouchedUiFiles++;
      excludedUntouchedUiSloc += f.sloc;
      continue;
    }
    apiHandDelta += f.handDeltaSloc;
    apiCliScaffolded += f.cliScaffoldedSloc;
    apiGenerated += f.generatedAndLocksSloc;
  }

  return {
    scaffoldingMode,
    cliCommandsUsed,
    handDeltaSloc,
    cliScaffoldedSloc,
    generatedAndLocksSloc,
    totalCommittedSloc,
    docsMiscSloc,
    fullWorkspace: {
      handDeltaSloc,
      cliScaffoldedSloc,
      generatedAndLocksSloc,
      totalCommittedSloc,
    },
    activeApiScope: {
      handDeltaSloc: apiHandDelta,
      cliScaffoldedSloc: apiCliScaffolded,
      generatedAndLocksSloc: apiGenerated,
      totalCommittedSloc: apiHandDelta + apiCliScaffolded + apiGenerated,
      excludedUntouchedUiFiles,
      excludedUntouchedUiSloc,
    },
    fileCount: byFile.length,
    byFile,
  };
}

function sliceBaseline(
  baseline: ScaffoldBaseline | null,
  subPrefix: string,
): ScaffoldBaseline | null {
  if (!baseline) return null;
  const prefix = subPrefix.replace(/\/+$/, "") + "/";
  const files: Record<string, BaselineFileEntry> = {};
  for (const [k, v] of Object.entries(baseline.files)) {
    if (k.startsWith(prefix)) {
      const rel = k.slice(prefix.length);
      files[rel] = { ...v, path: rel };
    }
  }
  return {
    ...baseline,
    rootDir: join(baseline.rootDir, subPrefix),
    files,
  };
}

export type WavePreset = "wave1" | "wave2" | "wave3";

export type ActiveScopePolicy = "include-ui" | "exclude-untouched-ui";

interface WaveTargetConfig {
  readonly stack: string;
  readonly relPath: string;
  readonly tracks: string[];
  readonly cliCommandsUsed: string[];
  readonly subTracks?: string[];
  readonly excludeUntouchedUi: boolean;
  readonly mcpLogged: boolean;
  readonly toolingNotes: string;
}

const WAVE_PRESETS: Record<
  WavePreset,
  {
    readonly title: string;
    readonly waveRelDir: string;
    readonly defaultOutRelDir: string;
    readonly scopeSectionHeading: string;
    readonly targets: readonly WaveTargetConfig[];
  }
> = {
  wave1: {
    title: "Phase F Wave F1 — Symmetric 3-Bucket LOC Audit",
    waveRelDir: "extended/subsystems/wave1",
    defaultOutRelDir: "results/subsystems/wave1",
    scopeSectionHeading:
      "## 2. Active API Scope 3-Bucket LOC *(Excluding Untouched `apps/*-web/`)*",
    targets: [
      {
        stack: "netscript",
        relPath: "netscript",
        tracks: [
          "S4 (KV/Garnet/Redis/PG)",
          "S5 (Workers)",
          "S7 (Streams)",
          "S9 (Prisma/Raw)",
        ],
        cliCommandsUsed: [
          "netscript --version",
          "netscript agent mcp",
          "netscript --help",
        ],
        excludeUntouchedUi: true,
        mcpLogged: true,
        toolingNotes:
          "Guided by netscript CLI + netscript agent mcp stdio invocations (NOTES.md).",
      },
      {
        stack: "encore",
        relPath: "encore",
        tracks: ["S4 (PG/Redis)", "S7 (Streams)", "S9 (SQLDatabase/mysql2)"],
        cliCommandsUsed: [
          "encore build docker (capture-encore-build.mjs)",
          "tsc --noEmit",
        ],
        subTracks: [
          "tracks/s4-postgres",
          "tracks/s4-redis",
          "tracks/s7-streams",
          "tracks/s9-pg",
          "tracks/s9-mysql",
        ],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes:
          "Multi-track standalone Encore.ts v1.58.10 apps bundled into one Dockerfile.",
      },
      {
        stack: "nestjs",
        relPath: "nestjs",
        tracks: [
          "S4 (BullMQ)",
          "S5 (worker_threads)",
          "S7 (SSE)",
          "S9 (TypeORM)",
        ],
        cliCommandsUsed: ["nest build", "tsc --noEmit"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "Standalone multi-track NestJS 11 + Express application.",
      },
      {
        stack: "laravel-rust",
        relPath: "laravel-rust",
        tracks: [
          "S4 (Redis/PG)",
          "S5 (tokio)",
          "S7 (SSE)",
          "S9 (SQLx PG/MySQL)",
        ],
        cliCommandsUsed: ["cargo (stage 2 release binary)"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "Single-crate multi-track Laravel for Rust 0.1.4 binary.",
      },
      {
        stack: "go-worker",
        relPath: "go-worker",
        tracks: ["S5 (Goroutine pool)"],
        cliCommandsUsed: ["go build"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "Focused S5 zero-dep Go worker server.",
      },
      {
        stack: "dotnet-worker",
        relPath: "dotnet-worker",
        tracks: ["S5 (.NET 9 Channel<T>)"],
        cliCommandsUsed: ["dotnet build"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "Focused S5 zero-NuGet .NET 9 Channel<T> worker server.",
      },
      {
        stack: "java-worker",
        relPath: "java-worker",
        tracks: ["S5 (Java 21 Virtual Threads)"],
        cliCommandsUsed: ["javac / jre"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes:
          "Focused S5 zero-dep Java 21 HttpServer + Virtual Threads worker.",
      },
    ],
  },
  wave2: {
    title: "Phase F Wave F2 — Symmetric 3-Bucket LOC Audit",
    waveRelDir: "extended/subsystems/wave2",
    defaultOutRelDir: "results/subsystems/wave2",
    scopeSectionHeading:
      "## 2. Active Scope 3-Bucket LOC *(S1 UI `apps/*-web/` Included; API-Only Lanes Exclude Untouched UI)*",
    targets: [
      {
        stack: "netscript",
        relPath: "netscript",
        tracks: [
          "S1 (Fresh 2 + Fresh UI SSR/Islands/Stream)",
          "S2 (@netscript/sdk BFF)",
          "S8 (@netscript/service/auth + RBAC)",
        ],
        cliCommandsUsed: [
          "netscript init",
          "netscript ui:init",
          "netscript plugin install auth",
          "netscript agent mcp",
        ],
        excludeUntouchedUi: false,
        mcpLogged: true,
        toolingNotes:
          "CLI-scaffolded NetScript v0.0.10 workspace with S1 UI included in active scope.",
      },
      {
        stack: "nextjs",
        relPath: "nextjs",
        tracks: ["S1 (Next.js App Router + RSC/Suspense)"],
        cliCommandsUsed: ["next build", "tsc --noEmit"],
        excludeUntouchedUi: false,
        mcpLogged: false,
        toolingNotes: "Next.js App Router S1 frontend application.",
      },
      {
        stack: "rails",
        relPath: "rails",
        tracks: ["S1 (Rails 8 ERB + Hotwire Turbo/Stimulus)"],
        cliCommandsUsed: ["rails / bundle"],
        excludeUntouchedUi: false,
        mcpLogged: false,
        toolingNotes: "Rails 8 ERB + Hotwire S1 frontend application.",
      },
      {
        stack: "dotnet-blazor",
        relPath: "dotnet-blazor",
        tracks: ["S1 (.NET 9 Blazor SSR + Interactive Server)"],
        cliCommandsUsed: ["dotnet publish"],
        excludeUntouchedUi: false,
        mcpLogged: false,
        toolingNotes: ".NET 9 Blazor S1 frontend application.",
      },
      {
        stack: "laravel-rust",
        relPath: "laravel-rust",
        tracks: [
          "S1 (Inertia + MiniJinja)",
          "S2 (BFF HTTP Client)",
          "S8 (Auth Guards + RBAC)",
        ],
        cliCommandsUsed: ["cargo build --release"],
        excludeUntouchedUi: false,
        mcpLogged: false,
        toolingNotes:
          "Laravel for Rust 0.1.4 S1 SSR/Inertia + S2 BFF + S8 Auth.",
      },
      {
        stack: "encore",
        relPath: "encore",
        tracks: ["S2 (Encore Client + BFF)", "S8 (authHandler + Gateway)"],
        cliCommandsUsed: ["encore build docker", "tsc --noEmit"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "API-only Encore.ts v1.58.10 S2/S8 services.",
      },
      {
        stack: "nestjs",
        relPath: "nestjs",
        tracks: ["S2 (NestJS BFF)", "S8 (Guards + RBAC + SSE Revocation)"],
        cliCommandsUsed: ["nest build", "tsc --noEmit"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "API-only NestJS 11 S2/S8 application.",
      },
    ],
  },
  wave3: {
    title: "Phase F Wave F3 — Symmetric 3-Bucket LOC Audit",
    waveRelDir: "extended/subsystems/wave3",
    defaultOutRelDir: "results/subsystems/wave3",
    scopeSectionHeading:
      "## 2. Active API Scope 3-Bucket LOC *(Excluding Untouched `apps/*-web/`)*",
    targets: [
      {
        stack: "netscript",
        relPath: "netscript",
        tracks: [
          "S3 (@netscript/plugin-sagas KV/PG)",
          "S6 (Triggers + Watchers + Cron)",
          "S10/S11 (Zod/oRPC + @netscript/telemetry)",
        ],
        cliCommandsUsed: [
          "netscript init",
          "netscript plugin install sagas",
          "netscript plugin install triggers",
          "netscript agent mcp",
        ],
        excludeUntouchedUi: true,
        mcpLogged: true,
        toolingNotes:
          "API-only CLI-scaffolded NetScript v0.0.10 Wave F3 workspace.",
      },
      {
        stack: "encore",
        relPath: "encore",
        tracks: [
          "S3 (Temporal Workflows)",
          "S6 (Cron + Webhooks + Watchers)",
          "S10/S11 (Encore + OTLP)",
        ],
        cliCommandsUsed: ["encore build docker", "tsc --noEmit"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "API-only Encore.ts v1.58.10 Wave F3 services.",
      },
      {
        stack: "nestjs",
        relPath: "nestjs",
        tracks: [
          "S3 (BullMQ State Machine)",
          "S6 (@nestjs/schedule + Webhooks + Watchers)",
          "S10/S11 (Validation + OTLP)",
        ],
        cliCommandsUsed: ["nest build", "tsc --noEmit"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "API-only NestJS 11 Wave F3 application.",
      },
      {
        stack: "laravel-rust",
        relPath: "laravel-rust",
        tracks: [
          "S3 (laravel::workflow Sagas)",
          "S6 (Schedule + Webhooks + Watchers)",
          "S10/S11 (serde + tracing-opentelemetry)",
        ],
        cliCommandsUsed: ["cargo build --release"],
        excludeUntouchedUi: true,
        mcpLogged: false,
        toolingNotes: "API-only Laravel for Rust 0.1.4 Wave F3 binary.",
      },
    ],
  },
};

async function isExistingDir(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

async function listSubDirs(
  parentDir: string,
  prefix: string,
): Promise<string[]> {
  const children: string[] = [];
  for await (const e of Deno.readDir(parentDir)) {
    if (e.isDirectory && !e.name.startsWith(".")) {
      children.push(`${prefix}/${e.name}`);
    }
  }
  children.sort();
  return children;
}

async function discoverNetscriptSubTracks(
  dir: string,
  includeApps: boolean,
): Promise<string[]> {
  const candidates: string[] = [];
  for (
    const legacy of ["s4-queues", "s5-workers", "s7-streams", "s9-orm"]
  ) {
    if (await isExistingDir(join(dir, legacy))) candidates.push(legacy);
  }
  const cliRoots = [
    "services",
    "plugins",
    "database",
    "streams",
    "workers",
    "sagas",
    "triggers",
    "auth",
    "contracts",
    ...(includeApps ? ["apps"] : []),
    "docker",
  ];
  const nestedRoots = new Set([
    "services",
    "plugins",
    "database",
    "streams",
    "workers",
    "sagas",
    "triggers",
    "auth",
    "apps",
  ]);
  for (const cliRoot of cliRoots) {
    const full = join(dir, cliRoot);
    if (!(await isExistingDir(full))) continue;
    candidates.push(cliRoot);
    if (nestedRoots.has(cliRoot)) {
      candidates.push(...(await listSubDirs(full, cliRoot)));
    }
  }
  return candidates;
}

async function discoverSubTracks(
  t: WaveTargetConfig,
  dir: string,
  includeApps: boolean,
): Promise<string[]> {
  if (t.stack === "netscript") {
    return await discoverNetscriptSubTracks(dir, includeApps);
  }
  if (t.subTracks && t.subTracks.length > 0) {
    const existing: string[] = [];
    for (const sub of t.subTracks) {
      if (await isExistingDir(join(dir, sub))) existing.push(sub);
    }
    return existing;
  }
  const tracksDir = join(dir, "tracks");
  if (await isExistingDir(tracksDir)) {
    return await listSubDirs(tracksDir, "tracks");
  }
  return [];
}

export interface WaveStackAudit {
  stack: string;
  path: string;
  tracks: string[];
  activeScopePolicy: ActiveScopePolicy;
  baselineDetected: boolean;
  report: ThreeBucketLocReport;
  trackBreakdown?: Record<string, ThreeBucketLocReport>;
  mcpLogged?: boolean;
  toolingNotes?: string;
}

export async function runWaveAudit(
  preset: WavePreset,
  outDir: string,
  waveRootOverride?: string,
): Promise<{ audits: WaveStackAudit[]; skipped: string[] }> {
  const cfg = WAVE_PRESETS[preset];
  const waveRoot = resolve(waveRootOverride ?? join(REPO_ROOT, cfg.waveRelDir));

  const audits: WaveStackAudit[] = [];
  const skipped: string[] = [];

  for (const t of cfg.targets) {
    const dir = join(waveRoot, t.relPath);
    if (!(await isExistingDir(dir))) {
      skipped.push(t.stack);
      continue;
    }

    let baseline: ScaffoldBaseline | null = null;
    try {
      const rawBase = await Deno.readTextFile(
        join(dir, "scaffold-baseline.json"),
      );
      baseline = JSON.parse(rawBase) as ScaffoldBaseline;
    } catch {
      baseline = null;
    }

    const report = await analyzeDirectoryLoc(dir, {
      baseline,
      scaffoldingMode: baseline
        ? baseline.scaffoldingMode
        : "standalone-packages",
      cliCommandsUsed: baseline?.cliCommandsUsed.length
        ? baseline.cliCommandsUsed
        : t.cliCommandsUsed,
      excludeUntouchedUi: t.excludeUntouchedUi,
    });

    const subTracks = await discoverSubTracks(t, dir, !t.excludeUntouchedUi);
    const trackBreakdown: Record<string, ThreeBucketLocReport> = {};
    for (const sub of subTracks) {
      const subBase = sliceBaseline(baseline, sub);
      trackBreakdown[sub] = await analyzeDirectoryLoc(join(dir, sub), {
        baseline: subBase,
        scaffoldingMode: baseline
          ? baseline.scaffoldingMode
          : "standalone-packages",
        cliCommandsUsed: report.cliCommandsUsed,
        excludeUntouchedUi: t.excludeUntouchedUi,
      });
    }

    const activeScopePolicy: ActiveScopePolicy = t.excludeUntouchedUi
      ? "exclude-untouched-ui"
      : "include-ui";

    const toolingNotes = baseline
      ? (t.excludeUntouchedUi
        ? `${t.toolingNotes} Mode: ${report.scaffoldingMode} (baseline captured; excluded untouched UI: ${report.activeApiScope.excludedUntouchedUiFiles}f / ${report.activeApiScope.excludedUntouchedUiSloc} SLOC).`
        : `${t.toolingNotes} Mode: ${report.scaffoldingMode} (baseline captured; UI apps/*-web/ included in active scope).`)
      : t.toolingNotes;

    audits.push({
      stack: t.stack,
      path: `${cfg.waveRelDir}/${t.relPath}`,
      tracks: t.tracks,
      activeScopePolicy,
      baselineDetected: baseline !== null,
      report,
      trackBreakdown: Object.keys(trackBreakdown).length > 0
        ? trackBreakdown
        : undefined,
      mcpLogged: t.mcpLogged,
      toolingNotes,
    });
  }

  const generatedAt = new Date().toISOString();
  await Deno.mkdir(outDir, { recursive: true });
  await Deno.writeTextFile(
    join(outDir, "loc-audit.json"),
    JSON.stringify(
      {
        generatedAt,
        preset,
        methodology:
          "3-bucket LOC analyzer separating handDeltaSloc, cliScaffoldedSloc, and generatedAndLocksSloc across fullWorkspace and activeApiScope (excluding untouched apps/*-web/ UI on API-only lanes while keeping apps/*-web/ included for S1 frontend projects).",
        skippedStacks: skipped,
        stacks: audits,
      },
      null,
      2,
    ) + "\n",
  );

  const md: string[] = [
    `# ${cfg.title}`,
    "",
    `> **Generated:** \`${generatedAt}\` by \`extended/subsystems/wave1/harness/analyze-loc.ts\``,
    "> **Methodological Standard:** Separates **`handDeltaSloc`** (human/agent authored code + scripts + config), **`cliScaffoldedSloc`** (unmodified CLI-generated boilerplate vs `scaffold-baseline.json`), and **`generatedAndLocksSloc`** (`.netscript/`, `.generated/`, `generated-client/`, `openapi.json`, `tokens.json`, lockfiles). Reports both **`fullWorkspace`** and **`activeApiScope`** (`include-ui` for `S1` frontend projects, `exclude-untouched-ui` for API-only stacks).",
    "",
    "## 1. Full Workspace 3-Bucket LOC",
    "",
    "| Stack | Tracks | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Notes |",
    "|---|---|---|---:|---:|---:|---:|---|",
    ...audits.map((a) =>
      `| \`${a.stack}\` | ${
        a.tracks.join(", ")
      } | \`${a.report.scaffoldingMode}\` | **${a.report.fullWorkspace.handDeltaSloc}** | ${a.report.fullWorkspace.cliScaffoldedSloc} | ${a.report.fullWorkspace.generatedAndLocksSloc} | ${a.report.fullWorkspace.totalCommittedSloc} | ${
        a.toolingNotes ?? ""
      } |`
    ),
    "",
    cfg.scopeSectionHeading,
    "",
    "| Stack | Policy | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Excluded Untouched UI (`files / SLOC`) |",
    "|---|---|---|---:|---:|---:|---:|---:|",
    ...audits.map((a) =>
      `| \`${a.stack}\` | \`${a.activeScopePolicy}\` | \`${a.report.scaffoldingMode}\` | **${a.report.activeApiScope.handDeltaSloc}** | ${a.report.activeApiScope.cliScaffoldedSloc} | ${a.report.activeApiScope.generatedAndLocksSloc} | ${a.report.activeApiScope.totalCommittedSloc} | ${a.report.activeApiScope.excludedUntouchedUiFiles} / ${a.report.activeApiScope.excludedUntouchedUiSloc} |`
    ),
    "",
    "## 3. Per-Directory / Track Breakdown (`activeApiScope`)",
    "",
    "| Stack / Sub-Directory | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` |",
    "|---|---|---:|---:|---:|---:|",
  ];

  for (const a of audits) {
    if (!a.trackBreakdown) continue;
    for (const [sub, r] of Object.entries(a.trackBreakdown)) {
      md.push(
        `| \`${a.stack}/${sub}\` | \`${r.scaffoldingMode}\` | **${r.activeApiScope.handDeltaSloc}** | ${r.activeApiScope.cliScaffoldedSloc} | ${r.activeApiScope.generatedAndLocksSloc} | ${r.activeApiScope.totalCommittedSloc} |`,
      );
    }
  }
  if (skipped.length > 0) {
    md.push("");
    md.push(`*Stacks not yet present on disk: \`${skipped.join("`, `")}\`.*`);
  }
  md.push("");

  await Deno.writeTextFile(join(outDir, "loc-audit.md"), md.join("\n"));

  for (const a of audits) {
    console.log(
      `${a.stack} (${a.activeScopePolicy}): mode=${a.report.scaffoldingMode} full=(handDelta=${a.report.fullWorkspace.handDeltaSloc}, cli=${a.report.fullWorkspace.cliScaffoldedSloc}, gen=${a.report.fullWorkspace.generatedAndLocksSloc}) activeApi=(handDelta=${a.report.activeApiScope.handDeltaSloc}, cli=${a.report.activeApiScope.cliScaffoldedSloc}, gen=${a.report.activeApiScope.generatedAndLocksSloc})`,
    );
  }
  if (skipped.length > 0) {
    console.log(`Skipped absent directories: ${skipped.join(", ")}`);
  }

  return { audits, skipped };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: [
      "capture-baseline",
      "analyze",
      "baseline",
      "scaffolding-mode",
      "cli-commands",
      "out",
      "out-dir",
    ],
    boolean: ["wave1", "wave2", "wave3", "include-ui"],
  });

  const cliCommandsUsed = (args["cli-commands"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (args["capture-baseline"]) {
    const mode = (args["scaffolding-mode"] as ScaffoldingMode | undefined) ??
      "cli-scaffolded";
    const baseline = await captureBaseline(
      args["capture-baseline"],
      cliCommandsUsed,
      mode,
    );
    const outPath = resolve(args.out ?? "scaffold-baseline.json");
    await Deno.mkdir(dirname(outPath), { recursive: true });
    await Deno.writeTextFile(outPath, JSON.stringify(baseline, null, 2) + "\n");
    console.log(
      `Captured scaffold baseline (${
        Object.keys(baseline.files).length
      } files) -> ${outPath}`,
    );
    Deno.exit(0);
  }

  if (args.analyze) {
    const baseline = args.baseline
      ? (JSON.parse(await Deno.readTextFile(args.baseline)) as ScaffoldBaseline)
      : null;
    const mode = args["scaffolding-mode"] as ScaffoldingMode | undefined;
    const report = await analyzeDirectoryLoc(args.analyze, {
      baseline,
      scaffoldingMode: mode,
      cliCommandsUsed,
      excludeUntouchedUi: !args["include-ui"],
    });
    if (args.out) {
      await Deno.mkdir(dirname(resolve(args.out)), { recursive: true });
      await Deno.writeTextFile(
        args.out,
        JSON.stringify(report, null, 2) + "\n",
      );
    }
    console.log(JSON.stringify(report, null, 2));
    Deno.exit(0);
  }

  const preset: WavePreset = args.wave3
    ? "wave3"
    : args.wave2
    ? "wave2"
    : "wave1";
  const outDir = resolve(
    args["out-dir"] ?? join(REPO_ROOT, WAVE_PRESETS[preset].defaultOutRelDir),
  );
  await runWaveAudit(preset, outDir);
}
