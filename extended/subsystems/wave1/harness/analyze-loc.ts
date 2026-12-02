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
  ".mjs": ["//"],
  ".cjs": ["//"],
  ".rs": ["//"],
  ".go": ["//"],
  ".cs": ["//"],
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
  ".mjs",
  ".cjs",
  ".rs",
  ".go",
  ".cs",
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
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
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
  const supportsXml = ext === ".xml" || ext === ".csproj";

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

async function discoverNetscriptSubTracks(dir: string): Promise<string[]> {
  const candidates: string[] = [];
  for (
    const legacy of ["s4-queues", "s5-workers", "s7-streams", "s9-orm"]
  ) {
    try {
      const st = await Deno.stat(join(dir, legacy));
      if (st.isDirectory) candidates.push(legacy);
    } catch { /* absent */ }
  }
  for (
    const cliRoot of [
      "services",
      "plugins",
      "database",
      "streams",
      "workers",
      "contracts",
      "docker",
    ]
  ) {
    const full = join(dir, cliRoot);
    try {
      const st = await Deno.stat(full);
      if (!st.isDirectory) continue;
      candidates.push(cliRoot);
      if (
        cliRoot === "services" ||
        cliRoot === "plugins" ||
        cliRoot === "database" ||
        cliRoot === "streams" ||
        cliRoot === "workers"
      ) {
        const children: string[] = [];
        for await (const e of Deno.readDir(full)) {
          if (e.isDirectory && !e.name.startsWith(".")) {
            children.push(`${cliRoot}/${e.name}`);
          }
        }
        children.sort();
        candidates.push(...children);
      }
    } catch { /* absent */ }
  }
  return candidates;
}

interface Wave1StackAudit {
  stack: string;
  path: string;
  tracks: string[];
  baselineDetected: boolean;
  report: ThreeBucketLocReport;
  trackBreakdown?: Record<string, ThreeBucketLocReport>;
  mcpLogged?: boolean;
  toolingNotes?: string;
}

async function runWave1Audit(outDir: string): Promise<void> {
  const wave1Root = join(REPO_ROOT, "extended/subsystems/wave1");
  const targets: Array<{
    stack: string;
    relPath: string;
    tracks: string[];
    cliCommandsUsed: string[];
    subTracks?: string[];
    mcpLogged: boolean;
    toolingNotes: string;
  }> = [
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
      mcpLogged: false,
      toolingNotes: "Standalone multi-track NestJS 11 + Express application.",
    },
    {
      stack: "laravel-rust",
      relPath: "laravel-rust",
      tracks: ["S4 (Redis/PG)", "S5 (tokio)", "S7 (SSE)", "S9 (SQLx PG/MySQL)"],
      cliCommandsUsed: ["cargo (stage 2 release binary)"],
      mcpLogged: false,
      toolingNotes: "Single-crate multi-track Laravel for Rust 0.1.4 binary.",
    },
    {
      stack: "go-worker",
      relPath: "go-worker",
      tracks: ["S5 (Goroutine pool)"],
      cliCommandsUsed: ["go build"],
      mcpLogged: false,
      toolingNotes: "Focused S5 zero-dep Go worker server.",
    },
    {
      stack: "dotnet-worker",
      relPath: "dotnet-worker",
      tracks: ["S5 (.NET 9 Channel<T>)"],
      cliCommandsUsed: ["dotnet build"],
      mcpLogged: false,
      toolingNotes: "Focused S5 zero-NuGet .NET 9 Channel<T> worker server.",
    },
    {
      stack: "java-worker",
      relPath: "java-worker",
      tracks: ["S5 (Java 21 Virtual Threads)"],
      cliCommandsUsed: ["javac / jre"],
      mcpLogged: false,
      toolingNotes:
        "Focused S5 zero-dep Java 21 HttpServer + Virtual Threads worker.",
    },
  ];

  const audits: Wave1StackAudit[] = [];
  for (const t of targets) {
    const dir = join(wave1Root, t.relPath);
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
    });

    const subTracks = t.stack === "netscript"
      ? await discoverNetscriptSubTracks(dir)
      : (t.subTracks ?? []);
    const trackBreakdown: Record<string, ThreeBucketLocReport> = {};
    for (const sub of subTracks) {
      const subBase = sliceBaseline(baseline, sub);
      trackBreakdown[sub] = await analyzeDirectoryLoc(join(dir, sub), {
        baseline: subBase,
        scaffoldingMode: baseline
          ? baseline.scaffoldingMode
          : "standalone-packages",
        cliCommandsUsed: report.cliCommandsUsed,
      });
    }

    const toolingNotes = baseline
      ? `${t.toolingNotes} Mode: ${report.scaffoldingMode} (baseline captured; excluded untouched UI: ${report.activeApiScope.excludedUntouchedUiFiles}f / ${report.activeApiScope.excludedUntouchedUiSloc} SLOC).`
      : t.toolingNotes;

    audits.push({
      stack: t.stack,
      path: `extended/subsystems/wave1/${t.relPath}`,
      tracks: t.tracks,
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
        methodology:
          "3-bucket LOC analyzer separating handDeltaSloc, cliScaffoldedSloc, and generatedAndLocksSloc across both fullWorkspace and activeApiScope (excluding untouched apps/*-web/ default UI files when auditing backend/API tracks).",
        stacks: audits,
      },
      null,
      2,
    ) + "\n",
  );

  const md: string[] = [
    "# Phase F Wave F1 — Symmetric 3-Bucket LOC Audit",
    "",
    `> **Generated:** \`${generatedAt}\` by \`extended/subsystems/wave1/harness/analyze-loc.ts\``,
    "> **Methodological Standard:** Separates **`handDeltaSloc`** (human/agent authored code + scripts + config), **`cliScaffoldedSloc`** (unmodified CLI-generated boilerplate vs `scaffold-baseline.json`), and **`generatedAndLocksSloc`** (`.netscript/`, `.generated/`, `generated-client/`, `openapi.json`, `tokens.json`, lockfiles). Reports both **`fullWorkspace`** and **`activeApiScope`** (excluding untouched `apps/*-web/` default UI directories).",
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
    "## 2. Active API Scope 3-Bucket LOC *(Excluding Untouched `apps/*-web/`)*",
    "",
    "| Stack | Mode | `handDeltaSloc` | `cliScaffoldedSloc` | `generatedAndLocksSloc` | `totalCommittedSloc` | Excluded Untouched UI (`files / SLOC`) |",
    "|---|---|---:|---:|---:|---:|---:|",
    ...audits.map((a) =>
      `| \`${a.stack}\` | \`${a.report.scaffoldingMode}\` | **${a.report.activeApiScope.handDeltaSloc}** | ${a.report.activeApiScope.cliScaffoldedSloc} | ${a.report.activeApiScope.generatedAndLocksSloc} | ${a.report.activeApiScope.totalCommittedSloc} | ${a.report.activeApiScope.excludedUntouchedUiFiles} / ${a.report.activeApiScope.excludedUntouchedUiSloc} |`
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
  md.push("");

  await Deno.writeTextFile(join(outDir, "loc-audit.md"), md.join("\n"));

  for (const a of audits) {
    console.log(
      `${a.stack}: mode=${a.report.scaffoldingMode} full=(handDelta=${a.report.fullWorkspace.handDeltaSloc}, cli=${a.report.fullWorkspace.cliScaffoldedSloc}, gen=${a.report.fullWorkspace.generatedAndLocksSloc}) activeApi=(handDelta=${a.report.activeApiScope.handDeltaSloc}, cli=${a.report.activeApiScope.cliScaffoldedSloc}, gen=${a.report.activeApiScope.generatedAndLocksSloc})`,
    );
  }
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
    boolean: ["wave1"],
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

  const outDir = resolve(
    args["out-dir"] ?? join(REPO_ROOT, "results/subsystems/wave1"),
  );
  await runWave1Audit(outDir);
}
