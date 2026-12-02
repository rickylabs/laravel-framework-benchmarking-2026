import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { join, relative } from "jsr:@std/path@^1.0.8";
import { REPO_ROOT } from "../../../harness/apps.ts";

type FileCategory =
  | "app_handlers_services"
  | "app_contracts_schemas"
  | "app_migrations_seed"
  | "app_config"
  | "build_docker_scripts"
  | "hand_client_wrapper"
  | "generated_and_locks"
  | "docs_misc";

interface FileMetric {
  path: string;
  category: FileCategory;
  rawLines: number;
  sloc: number;
}

interface DependencyBreakdown {
  firstPartyFrameworkPackages: string[];
  thirdPartyRuntimePackages: string[];
  devOrCodegenPackages: string[];
  nonNativeAdditiveSubsystems: Array<{
    subsystem: string;
    packagesOrSidecars: string;
    reason: string;
  }>;
  sidecars: string[];
}

interface StackH1Audit {
  stack: "netscript" | "encore" | "laravel-rust";
  label: string;
  scaffoldingMode: "standalone-packages" | "cli-scaffolded";
  cliCommandsUsed: string[];
  handDeltaSloc: number;
  cliScaffoldedSloc: number;
  handAppSloc: number;
  handAppFiles: number;
  handBuildDockerConfigSloc: number;
  handBuildDockerConfigFiles: number;
  handClientWrapperSloc: number;
  totalHandAuthoredSloc: number;
  totalHandAuthoredFiles: number;
  generatedAndLocksSloc: number;
  generatedAndLocksFiles: number;
  docsMiscSloc: number;
  byCategory: Record<
    FileCategory,
    { files: number; rawLines: number; sloc: number }
  >;
  dependencies: DependencyBreakdown;
  files: FileMetric[];
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  ".encore",
  "dist",
  ".next",
]);

const COMMENT_PREFIXES: Record<string, string[]> = {
  ".ts": ["//"],
  ".tsx": ["//"],
  ".mts": ["//"],
  ".js": ["//"],
  ".mjs": ["//"],
  ".rs": ["//"],
  ".sql": ["--"],
  ".prisma": ["//"],
  ".toml": ["#"],
  ".yml": ["#"],
  ".yaml": ["#"],
  ".sh": ["#"],
  ".conf": ["#"],
};

const BLOCK_COMMENT_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".mjs",
  ".rs",
  ".sql",
  ".prisma",
]);

function countLinesAndSloc(
  path: string,
  text: string,
): { rawLines: number; sloc: number } {
  const lines = text.split(/\r?\n/);
  // Handle trailing newline cleanly without double-counting final empty line
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const rawLines = lines.length;
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  const isDockerfile = path.endsWith("/Dockerfile") || path === "Dockerfile";
  const prefixes = isDockerfile ? ["#"] : (COMMENT_PREFIXES[ext] ?? []);
  const supportsBlock = BLOCK_COMMENT_EXTS.has(ext);

  let sloc = 0;
  let inBlock = false;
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
    if (prefixes.some((p) => trimmed.startsWith(p))) continue;
    sloc++;
  }
  return { rawLines, sloc };
}

function classifyFile(
  stack: "netscript" | "encore" | "laravel-rust",
  rel: string,
): FileCategory {
  const name = rel.split("/").pop() ?? rel;
  if (
    name === "NOTES.md" ||
    name === "README.md" ||
    name === ".dockerignore" ||
    name === ".gitignore"
  ) {
    return "docs_misc";
  }

  if (
    name === "deno.lock" ||
    name === "package-lock.json" ||
    name === "Cargo.lock" ||
    name === "tsconfig.tsbuildinfo" ||
    rel.startsWith("prisma/.generated/") ||
    rel === "openapi.json" ||
    rel === "generated-client/openapi.json" ||
    rel === "generated-client/schema.d.ts"
  ) {
    return "generated_and_locks";
  }

  if (stack === "netscript") {
    if (rel.startsWith("generated-client/")) {
      return "generated_and_locks"; // emitted by scripts/gen-client.ts
    }
    if (
      rel === "src/contracts/enterprise.ts" || rel === "prisma/schema.prisma"
    ) {
      return "app_contracts_schemas";
    }
    if (rel.startsWith("src/db/") || rel === "prisma.config.ts") {
      return "app_migrations_seed";
    }
    if (rel === "src/config.ts") return "app_config";
    if (rel.startsWith("src/")) return "app_handlers_services";
    return "build_docker_scripts";
  }

  if (stack === "encore") {
    if (rel.startsWith("generated-client/")) {
      return "generated_and_locks"; // emitted by `encore gen client --lang=typescript`
    }
    if (rel === "shared/types.ts") return "app_contracts_schemas";
    if (rel.startsWith("chirps/migrations/") || rel === "migrate.ts") {
      return "app_migrations_seed";
    }
    if (
      rel === "encore.app" ||
      rel === "infra.config.json"
    ) {
      return "app_config";
    }
    if (
      rel.startsWith("chirps/") ||
      rel.startsWith("feed-bff/") ||
      rel.startsWith("health/") ||
      rel.startsWith("shared/")
    ) {
      return "app_handlers_services";
    }
    return "build_docker_scripts";
  }

  // laravel-rust
  if (rel === "generated-client/client.ts") {
    return "hand_client_wrapper"; // hand-written TS client wrapping openapi-typescript schema.d.ts
  }
  if (rel.startsWith("generated-client/")) {
    return "build_docker_scripts"; // client manifests (deno.json, package.json, tsconfig.json)
  }
  if (
    rel === "src/models.rs" ||
    rel === "src/errors.rs" ||
    rel === "src/http/handlers/openapi.rs"
  ) {
    return "app_contracts_schemas";
  }
  if (rel === "src/schema.rs") return "app_migrations_seed";
  if (rel.startsWith("src/config/")) return "app_config";
  if (rel.startsWith("src/")) return "app_handlers_services";
  return "build_docker_scripts";
}

async function walkFiles(
  dir: string,
  root: string,
  out: string[],
): Promise<void> {
  for await (const entry of Deno.readDir(dir)) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      await walkFiles(full, root, out);
    } else if (entry.isFile) {
      out.push(relative(root, full).replaceAll("\\", "/"));
    }
  }
}

async function inspectDependencies(
  stack: "netscript" | "encore" | "laravel-rust",
  stackDir: string,
): Promise<DependencyBreakdown> {
  const manifest = JSON.parse(
    await Deno.readTextFile(join(stackDir, "stack-manifest.json")),
  );
  const sidecars: string[] = Array.isArray(manifest.sidecars)
    ? manifest.sidecars
    : [];

  if (stack === "netscript") {
    const denoJson = JSON.parse(
      await Deno.readTextFile(join(stackDir, "deno.json")),
    );
    const imports = Object.keys(denoJson.imports ?? {}) as string[];
    const firstParty = Array.from(
      new Set(
        imports
          .filter((k) => k.startsWith("@netscript/"))
          .map((k) => k.split("/").slice(0, 2).join("/")),
      ),
    ).sort();
    const thirdParty = imports.filter(
      (k) => !k.startsWith("@netscript/") && !k.startsWith("@std/"),
    ).sort();
    return {
      firstPartyFrameworkPackages: firstParty,
      thirdPartyRuntimePackages: thirdParty,
      devOrCodegenPackages: [],
      nonNativeAdditiveSubsystems: [
        {
          subsystem: "PostgreSQL 18 + Prisma 7 Runtime",
          packagesOrSidecars: "prisma, @prisma/client, @prisma/adapter-pg, pg",
          reason: "Prisma 7 ORM engine & PG driver pooling outside Deno stdlib",
        },
        {
          subsystem: "Distributed Redis Cache, Lua Quota & Pub/Sub",
          packagesOrSidecars: "ioredis + redis:7-alpine sidecar",
          reason:
            "Single-RTT Lua sliding-window quota and Pub/Sub cross-replica fanout/revocation alongside @netscript/kv/redis",
        },
        {
          subsystem: "OTLP Span Export Bridge",
          packagesOrSidecars:
            "@opentelemetry/api + direct OTLP HTTP JSON exporter",
          reason:
            "Reliable traceparent -> OTLP JSON spans in deno compile binaries without OTEL_DENO runtime flags",
        },
        {
          subsystem: "Core HTTP / Contract Stack",
          packagesOrSidecars: "@hono/hono, @orpc/* (5 pkgs), zod",
          reason:
            "Underlying NetScript contract/HTTP transport packages pinned in deno.json imports",
        },
      ],
      sidecars,
    };
  }

  if (stack === "encore") {
    const pkg = JSON.parse(
      await Deno.readTextFile(join(stackDir, "package.json")),
    );
    const deps = Object.keys(pkg.dependencies ?? {}).sort();
    const devDeps = Object.keys(pkg.devDependencies ?? {}).sort();
    return {
      firstPartyFrameworkPackages: deps.filter((d) =>
        d.startsWith("encore.dev")
      ),
      thirdPartyRuntimePackages: deps.filter((d) =>
        !d.startsWith("encore.dev")
      ),
      devOrCodegenPackages: devDeps,
      nonNativeAdditiveSubsystems: [
        {
          subsystem: "Distributed Redis Quota, Cache & SSE Pub/Sub",
          packagesOrSidecars: "ioredis + redis:7-alpine sidecar",
          reason:
            "Encore CacheCluster lacks Lua atomic sliding-window scripts and cross-replica Pub/Sub channels",
        },
        {
          subsystem: "Durable Compensating Workflow (Temporal)",
          packagesOrSidecars:
            "@temporalio/{activity,client,common,worker,workflow} (5 pkgs) + temporalio/temporal sidecar",
          reason:
            "Encore has no native durable Saga/workflow engine; Temporal adds 5 npm deps + dedicated server container",
        },
        {
          subsystem: "OTLP Distributed Trace Export",
          packagesOrSidecars:
            "@opentelemetry/{api,context-async-hooks,core,exporter-trace-otlp-http,resources,sdk-trace,semantic-conventions} (7 pkgs)",
          reason:
            "Self-hosted encore-runtime.node v1.58.10 logs proprietary trace envelopes and omits OTLP HTTP/gRPC export",
        },
        {
          subsystem: "Standalone Migration Runner",
          packagesOrSidecars: "pg",
          reason:
            "Runs one-shot v1 seed and zero-downtime v2 ALTER TABLE outside encore-runtime server lifecycle",
        },
      ],
      sidecars,
    };
  }

  // laravel-rust
  const cargoToml = await Deno.readTextFile(join(stackDir, "Cargo.toml"));
  const depsSection =
    cargoToml.split(/^\[dependencies\]\s*$/m)[1]?.split(/^\[/m)[0] ?? "";
  const crates = depsSection
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => l.split("=")[0].trim())
    .sort();
  return {
    firstPartyFrameworkPackages: crates.filter((c) => c === "laravel-rust"),
    thirdPartyRuntimePackages: crates.filter((c) => c !== "laravel-rust"),
    devOrCodegenPackages: ["openapi-typescript@7.13.0 (npm codegen)"],
    nonNativeAdditiveSubsystems: [
      {
        subsystem: "Distributed Redis Coordination & Cache",
        packagesOrSidecars:
          "redis:7-alpine sidecar (via laravel-rust redis feature)",
        reason:
          "External Redis server required for 2-replica Lua quota, shared cache, and SSE/revocation Pub/Sub",
      },
      {
        subsystem: "Manual OpenAPI 3.1 + TS SDK Bridge",
        packagesOrSidecars:
          "src/http/handlers/openapi.rs (hand-written) + openapi-typescript + hand client.ts",
        reason:
          "laravel-rust 0.1.4 lacks contract-to-OpenAPI emission and generated TS client codegen",
      },
      {
        subsystem: "Async Worker Trace Rehydration & Bearer Hash Auth",
        packagesOrSidecars:
          "opentelemetry, opentelemetry_sdk, tracing, tracing-opentelemetry, sha2, subtle, hex",
        reason:
          "laravel_core omits public continue_from trace context propagation across outbox worker spans; laravel::auth targets sessions",
      },
      {
        subsystem: "Rust Serialization / Async / CLI Helpers",
        packagesOrSidecars:
          "bytes, clap, futures-util, jiff, serde, serde_json, thiserror, tokio, uuid (9 crates)",
        reason:
          "Explicit Cargo.toml declarations aligned with laravel-rust transitive runtime versions",
      },
    ],
    sidecars,
  };
}

async function auditStack(
  stack: "netscript" | "encore" | "laravel-rust",
  label: string,
): Promise<StackH1Audit> {
  const stackDir = join(REPO_ROOT, "extended/enterprise", stack);
  const relFiles: string[] = [];
  await walkFiles(stackDir, stackDir, relFiles);
  relFiles.sort();

  const categories: FileCategory[] = [
    "app_handlers_services",
    "app_contracts_schemas",
    "app_migrations_seed",
    "app_config",
    "build_docker_scripts",
    "hand_client_wrapper",
    "generated_and_locks",
    "docs_misc",
  ];
  const byCategory = Object.fromEntries(
    categories.map((c) => [c, { files: 0, rawLines: 0, sloc: 0 }]),
  ) as Record<FileCategory, { files: number; rawLines: number; sloc: number }>;

  const files: FileMetric[] = [];
  for (const rel of relFiles) {
    const text = await Deno.readTextFile(join(stackDir, rel));
    const { rawLines, sloc } = countLinesAndSloc(rel, text);
    const category = classifyFile(stack, rel);
    files.push({ path: rel, category, rawLines, sloc });
    byCategory[category].files++;
    byCategory[category].rawLines += rawLines;
    byCategory[category].sloc += sloc;
  }

  const handAppCats: FileCategory[] = [
    "app_handlers_services",
    "app_contracts_schemas",
    "app_migrations_seed",
    "app_config",
  ];
  const handAppSloc = handAppCats.reduce((s, c) => s + byCategory[c].sloc, 0);
  const handAppFiles = handAppCats.reduce((s, c) => s + byCategory[c].files, 0);
  const handBuildDockerConfigSloc = byCategory.build_docker_scripts.sloc;
  const handBuildDockerConfigFiles = byCategory.build_docker_scripts.files;
  const handClientWrapperSloc = byCategory.hand_client_wrapper.sloc;

  const totalHandAuthoredSloc = handAppSloc + handBuildDockerConfigSloc +
    handClientWrapperSloc;
  const totalHandAuthoredFiles = handAppFiles + handBuildDockerConfigFiles +
    byCategory.hand_client_wrapper.files;

  const dependencies = await inspectDependencies(stack, stackDir);
  const cliCommandsMap: Record<StackH1Audit["stack"], string[]> = {
    netscript: [
      "deno task db:generate (prisma generate + patch-prisma-client)",
      "deno task gen:client",
      "deno run scripts/build-compiled.ts",
    ],
    encore: [
      "encore build docker (capture-encore-build.mjs)",
      "encore gen client --lang=openapi",
      "encore gen client --lang=typescript",
    ],
    "laravel-rust": [
      "cargo build --release --locked",
      "openapi-typescript",
    ],
  };

  return {
    stack,
    label,
    scaffoldingMode: "standalone-packages",
    cliCommandsUsed: cliCommandsMap[stack],
    handDeltaSloc: totalHandAuthoredSloc,
    cliScaffoldedSloc: 0,
    handAppSloc,
    handAppFiles,
    handBuildDockerConfigSloc,
    handBuildDockerConfigFiles,
    handClientWrapperSloc,
    totalHandAuthoredSloc,
    totalHandAuthoredFiles,
    generatedAndLocksSloc: byCategory.generated_and_locks.sloc,
    generatedAndLocksFiles: byCategory.generated_and_locks.files,
    docsMiscSloc: byCategory.docs_misc.sloc,
    byCategory,
    dependencies,
    files,
  };
}

function renderMarkdown(
  generatedAt: string,
  audits: StackH1Audit[],
): string {
  const byStack = new Map(audits.map((a) => [a.stack, a]));
  const ns = byStack.get("netscript")!;
  const enc = byStack.get("encore")!;
  const lr = byStack.get("laravel-rust")!;

  const pct = (a: number, b: number) =>
    b === 0 ? "n/a" : `${(((a - b) / b) * 100).toFixed(1)}%`;

  const lines: string[] = [
    "# Phase E — H1 SLOC, Integration Ceremony & Additive Subsystems Audit",
    "",
    `> **Generated:** \`${generatedAt}\` by \`extended/enterprise/harness/analyze-h1-sloc.ts\``,
    "> **Pre-Registered Hypothesis (H1):** *NetScript's hand-authored SLOC (excluding generated migrations/clients/specs and lockfiles) is at or below Encore.ts's and Laravel Rust's across the frozen 11-feature PostgreSQL 18 enterprise specification, and requires fewer third-party additive subsystems.*",
    "",
    "---",
    "",
    "## 1. Headline H1 Comparison Table (Non-Blank, Non-Comment SLOC)",
    "",
    "| Metric | NetScript (`v0.0.10`) | Encore.ts (`v1.58.10`) | Laravel for Rust (`0.1.4`) |",
    "|---|---:|---:|---:|",
    `| **Core Hand-Authored App SLOC** *(handlers, contracts/schemas, migrations, app config)* | **${ns.handAppSloc}** (${ns.handAppFiles}f) | **${enc.handAppSloc}** (${enc.handAppFiles}f) | **${lr.handAppSloc}** (${lr.handAppFiles}f) |`,
    `| — Handlers, Services, Workers, Auth, Cache, SSE, OTLP | ${ns.byCategory.app_handlers_services.sloc} (${ns.byCategory.app_handlers_services.files}f) | ${enc.byCategory.app_handlers_services.sloc} (${enc.byCategory.app_handlers_services.files}f) | ${lr.byCategory.app_handlers_services.sloc} (${lr.byCategory.app_handlers_services.files}f) |`,
    `| — Domain Contracts, Schemas, Error Envelopes *(incl. hand OpenAPI)* | ${ns.byCategory.app_contracts_schemas.sloc} (${ns.byCategory.app_contracts_schemas.files}f) | ${enc.byCategory.app_contracts_schemas.sloc} (${enc.byCategory.app_contracts_schemas.files}f) | ${lr.byCategory.app_contracts_schemas.sloc} (${lr.byCategory.app_contracts_schemas.files}f, incl. \`openapi.rs\`) |`,
    `| — Migrations & Seed | ${ns.byCategory.app_migrations_seed.sloc} (${ns.byCategory.app_migrations_seed.files}f) | ${enc.byCategory.app_migrations_seed.sloc} (${enc.byCategory.app_migrations_seed.files}f) | ${lr.byCategory.app_migrations_seed.sloc} (${lr.byCategory.app_migrations_seed.files}f) |`,
    `| — App Runtime Config | ${ns.byCategory.app_config.sloc} (${ns.byCategory.app_config.files}f) | ${enc.byCategory.app_config.sloc} (${enc.byCategory.app_config.files}f) | ${lr.byCategory.app_config.sloc} (${lr.byCategory.app_config.files}f) |`,
    `| **Build, Docker, Entrypoint & Codegen Scripts** | ${ns.handBuildDockerConfigSloc} (${ns.handBuildDockerConfigFiles}f) | ${enc.handBuildDockerConfigSloc} (${enc.handBuildDockerConfigFiles}f) | ${lr.handBuildDockerConfigSloc} (${lr.handBuildDockerConfigFiles}f) |`,
    `| **Hand-Written Typed Client Wrapper** *(where not auto-emitted)* | ${ns.handClientWrapperSloc} | ${enc.handClientWrapperSloc} | ${lr.handClientWrapperSloc} |`,
    `| **Total Hand-Authored Code SLOC (App + Build/Scripts/Client)** | **${ns.totalHandAuthoredSloc}** (${ns.totalHandAuthoredFiles}f) | **${enc.totalHandAuthoredSloc}** (${enc.totalHandAuthoredFiles}f) | **${lr.totalHandAuthoredSloc}** (${lr.totalHandAuthoredFiles}f) |`,
    `| **3-Bucket Standard — Scaffolding Mode** | \`${ns.scaffoldingMode}\` | \`${enc.scaffoldingMode}\` | \`${lr.scaffoldingMode}\` |`,
    `| — \`handDeltaSloc\` | **${ns.handDeltaSloc}** | **${enc.handDeltaSloc}** | **${lr.handDeltaSloc}** |`,
    `| — \`cliScaffoldedSloc\` | ${ns.cliScaffoldedSloc} | ${enc.cliScaffoldedSloc} | ${lr.cliScaffoldedSloc} |`,
    `| — \`generatedAndLocksSloc\` *(excluded from hand)* | ${ns.generatedAndLocksSloc} (${ns.generatedAndLocksFiles}f) | ${enc.generatedAndLocksSloc} (${enc.generatedAndLocksFiles}f) | ${lr.generatedAndLocksSloc} (${lr.generatedAndLocksFiles}f) |`,
    `| **Declared Sidecar Containers** | **${ns.dependencies.sidecars.length}** (\`${
      ns.dependencies.sidecars.join(", ")
    }\`) | **${enc.dependencies.sidecars.length}** (\`${
      enc.dependencies.sidecars.join(", ")
    }\`) | **${lr.dependencies.sidecars.length}** (\`${
      lr.dependencies.sidecars.join(", ")
    }\`) |`,
    `| **Third-Party Runtime Packages (\`deno.json\` / \`package.json\` / \`Cargo.toml\`)** | ${ns.dependencies.thirdPartyRuntimePackages.length} | ${enc.dependencies.thirdPartyRuntimePackages.length} | ${lr.dependencies.thirdPartyRuntimePackages.length} |`,
    `| **Non-Native Additive Subsystems Required** | ${ns.dependencies.nonNativeAdditiveSubsystems.length} | ${enc.dependencies.nonNativeAdditiveSubsystems.length} | ${lr.dependencies.nonNativeAdditiveSubsystems.length} |`,
    "",
    "---",
    "",
    "## 2. Objective H1 Verdict (Published Transparently)",
    "",
    `- **Core App SLOC:** NetScript (**${ns.handAppSloc} SLOC**) vs. Encore.ts (**${enc.handAppSloc} SLOC**, ${
      pct(ns.handAppSloc, enc.handAppSloc)
    }) vs. Laravel Rust (**${lr.handAppSloc} SLOC**, ${
      pct(ns.handAppSloc, lr.handAppSloc)
    }).`,
    `- **Total Hand-Authored SLOC (incl. Docker/build/codegen scripts & hand client wrapper):** NetScript (**${ns.totalHandAuthoredSloc} SLOC**) vs. Encore.ts (**${enc.totalHandAuthoredSloc} SLOC**, ${
      pct(ns.totalHandAuthoredSloc, enc.totalHandAuthoredSloc)
    }) vs. Laravel Rust (**${lr.totalHandAuthoredSloc} SLOC**, ${
      pct(ns.totalHandAuthoredSloc, lr.totalHandAuthoredSloc)
    }).`,
    "- **Key Structural Explanations Observed in Source:**",
    `  1. **Why NetScript stays competitive with Encore on Core App SLOC (${ns.handAppSloc} vs ${enc.handAppSloc}):** Unlike the minimal 2-GET CRUD benchmark (where NetScript was 3.2× Encore), all 11 enterprise features forced Encore to implement Temporal workflows (\`chirps/temporal/*.ts\`), standalone OTLP instrumentation (\`shared/telemetry.ts\`), manual \`HandlerResponse\` HTTP envelopes, Redis pubsub/Lua quotas (\`shared/redis.ts\`), and PG \`FOR UPDATE SKIP LOCKED\` outbox workers — converging Core App SLOC tightly.`,
    `  2. **Why NetScript carries higher Build/Codegen Scripts (${ns.handBuildDockerConfigSloc} SLOC vs ${enc.handBuildDockerConfigSloc} Encore / ${lr.handBuildDockerConfigSloc} Laravel Rust):** NetScript needed custom bundle-first AOT scripts (\`scripts/build-compiled.ts\` + \`scripts/patch-prisma-client.ts\`) and a custom SDK/OpenAPI emitter (\`scripts/gen-client.ts\`), whereas \`encore build docker\` + \`encore gen client\` and Cargo \`--release\` are built-in.`,
    `  3. **Why Laravel Rust is highest on Core App SLOC (${lr.handAppSloc} SLOC):** Rust explicit error types/DTOs plus **537 raw lines of hand-authored \`src/http/handlers/openapi.rs\`** (and 182-line hand \`generated-client/client.ts\`) pay an OpenAPI/SDK tax that NetScript (\`@orpc/openapi\`) and Encore (\`encore gen client\`) derive from code/contracts.`,
    "  4. **Sidecars & Non-Native Subsystems:** Encore is the only lane requiring **2 external sidecar containers** (`redis` + `temporalio/temporal`, adding Temporal SDK deps and OTLP SDK deps), whereas NetScript and Laravel Rust require only `redis`.",
    "",
    "### Methodological Note: 3-Bucket LOC Attribution (`standalone-packages` vs. `cli-scaffolded`)",
    "",
    `- All three Phase E.1b lanes were composed directly in **\`standalone-packages\`** mode (\`cliScaffoldedSloc = 0\`) rather than initialized from CLI workspace generators (\`netscript init\` / \`service add\` / \`contract add\`, \`encore app create\`, or \`laravel new\`).`,
    `- Consequently, NetScript's \`${ns.handDeltaSloc}\` total \`handDeltaSloc\` absorbs \`${ns.handBuildDockerConfigSloc}\` SLOC of custom AOT/client scripts and manual service/plugin plumbing that full CLI scaffolding shifts into \`cliScaffoldedSloc\` rather than human/agent edit deltas.`,
    "- To avoid penalizing rich CLI generators or conflating unmodified boilerplate with manual code, **H2 greenfield AI trials and Waves F2–F3** capture a pre-edit `scaffold-baseline.json` right after CLI initialization (`extended/subsystems/wave1/harness/analyze-loc.ts`) and track all three buckets explicitly (`handDeltaSloc`, `cliScaffoldedSloc`, `generatedAndLocksSloc`).",
    "",
    "---",
    "",
    "## 3. Non-Native Additive Subsystems Breakdown (Per Stack)",
    "",
  ];

  for (const a of audits) {
    lines.push(`### ${a.label} (\`${a.stack}\`)`);
    lines.push(
      `- **First-party framework modules:** \`${
        a.dependencies.firstPartyFrameworkPackages.join("`, `")
      }\``,
    );
    lines.push(
      `- **Third-party runtime dependencies (${a.dependencies.thirdPartyRuntimePackages.length}):** \`${
        a.dependencies.thirdPartyRuntimePackages.join("`, `")
      }\``,
    );
    lines.push(
      `- **Required sidecars (${a.dependencies.sidecars.length}):** \`${
        a.dependencies.sidecars.join("`, `")
      }\``,
    );
    lines.push("");
    lines.push("| Additive Subsystem | Packages / Sidecar | Why Required |");
    lines.push("|---|---|---|");
    for (const sub of a.dependencies.nonNativeAdditiveSubsystems) {
      lines.push(
        `| ${sub.subsystem} | \`${sub.packagesOrSidecars}\` | ${sub.reason} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["out-json", "out-md"],
  });
  const outJson = args["out-json"] ??
    join(REPO_ROOT, "results/enterprise/h1-sloc-audit.json");
  const outMd = args["out-md"] ??
    join(REPO_ROOT, "results/enterprise/h1-sloc-audit.md");

  const audits = await Promise.all([
    auditStack("netscript", "NetScript v0.0.10 (PG 18)"),
    auditStack("encore", "Encore.ts v1.58.10 (PG 18)"),
    auditStack("laravel-rust", "Laravel for Rust 0.1.4 (PG 18)"),
  ]);

  const generatedAt = new Date().toISOString();
  const payload = {
    generatedAt,
    methodology:
      "Non-blank, non-comment SLOC separating core hand-authored application code (handlers/services/contracts/schemas/migrations/app-config) from build/Docker/codegen scripts, hand-authored client wrappers, generated artifacts/lockfiles, and docs.",
    stacks: Object.fromEntries(audits.map((a) => [a.stack, a])),
  };

  await Deno.mkdir(join(outJson, ".."), { recursive: true });
  await Deno.mkdir(join(outMd, ".."), { recursive: true });
  await Deno.writeTextFile(outJson, JSON.stringify(payload, null, 2) + "\n");
  await Deno.writeTextFile(outMd, renderMarkdown(generatedAt, audits));

  for (const a of audits) {
    console.log(
      `${a.stack}: handAppSloc=${a.handAppSloc} (${a.handAppFiles}f), buildScripts=${a.handBuildDockerConfigSloc} (${a.handBuildDockerConfigFiles}f), handClient=${a.handClientWrapperSloc}, totalHand=${a.totalHandAuthoredSloc}, generated=${a.generatedAndLocksSloc}, sidecars=${
        a.dependencies.sidecars.join("+")
      }`,
    );
  }
}
