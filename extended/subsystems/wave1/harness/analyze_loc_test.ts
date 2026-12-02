import { assertEquals } from "jsr:@std/assert@^1";
import { join } from "jsr:@std/path@^1";
import {
  analyzeDirectoryLoc,
  captureBaseline,
  countLinesAndSloc,
  isDefaultWebUiPath,
  isGeneratedOrLockPath,
  runWaveAudit,
} from "./analyze-loc.ts";

Deno.test("isGeneratedOrLockPath separates generated artifacts and locks from authored code", () => {
  assertEquals(isGeneratedOrLockPath("deno.lock"), true);
  assertEquals(isGeneratedOrLockPath("package-lock.json"), true);
  assertEquals(isGeneratedOrLockPath("prisma/.generated/client.ts"), true);
  assertEquals(isGeneratedOrLockPath(".netscript/docs/MANIFEST.md"), true);
  assertEquals(isGeneratedOrLockPath("generated-client/openapi.json"), true);
  assertEquals(isGeneratedOrLockPath("src/services/chirps.ts"), false);
});

Deno.test("captureBaseline + analyzeDirectoryLoc cleanly separate unmodified, edited, new, and generated LOC", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "loc-audit-test-" });
  try {
    await Deno.mkdir(join(tmp, "src"), { recursive: true });
    await Deno.mkdir(join(tmp, ".netscript"), { recursive: true });

    // Unmodified CLI scaffold file (4 code lines)
    await Deno.writeTextFile(
      join(tmp, "deno.json"),
      `{\n  "name": "app",\n  "version": "0.1.0"\n}\n`,
    );
    // Scaffolded file that will later be edited (4 code lines originally)
    await Deno.writeTextFile(
      join(tmp, "src/app.ts"),
      `// header comment\nimport { serve } from "./lib.ts";\nconst port = 8000;\nserve(port);\n`,
    );
    // Generated lock/doc files (3 code lines total)
    await Deno.writeTextFile(
      join(tmp, "deno.lock"),
      `{\n  "version": "4"\n}\n`,
    );
    await Deno.writeTextFile(
      join(tmp, ".netscript/meta.json"),
      `{"ok":true}\n`,
    );

    const baseline = await captureBaseline(tmp, ["netscript init --name app"]);
    assertEquals(baseline.scaffoldingMode, "cli-scaffolded");
    assertEquals(baseline.cliCommandsUsed, ["netscript init --name app"]);

    // Simulate agent edits:
    // 1. Add 2 real lines + 1 blank + 1 comment to src/app.ts -> handDelta = +2, cliScaffolded = 3
    await Deno.writeTextFile(
      join(tmp, "src/app.ts"),
      `// header comment\nimport { serve } from "./lib.ts";\n// added note\n\nconst port = 8000;\nconst env = "prod";\nserve(port, env);\n`,
    );
    // Notice "serve(port);" changed to "serve(port, env);" -> shared unchanged lines = 2 (`import...`, `const port = 8000;`),
    // edited+added lines = 2 (`const env = "prod";`, `serve(port, env);`), total SLOC in src/app.ts = 4.
    // 2. Add a brand new hand-authored file (3 SLOC)
    await Deno.writeTextFile(
      join(tmp, "src/handler.ts"),
      `export function ping(): string {\n  return "pong";\n}\n`,
    );

    const report = await analyzeDirectoryLoc(tmp, { baseline });
    assertEquals(report.scaffoldingMode, "cli-scaffolded");
    // Unmodified deno.json (4) + 2 unchanged lines in src/app.ts = 6
    assertEquals(report.cliScaffoldedSloc, 6);
    // 2 new/edited lines in src/app.ts + 3 lines in src/handler.ts = 5
    assertEquals(report.handDeltaSloc, 5);
    // deno.lock (3) + .netscript/meta.json (1) = 4
    assertEquals(report.generatedAndLocksSloc, 4);
    assertEquals(
      report.totalCommittedSloc,
      report.handDeltaSloc + report.cliScaffoldedSloc +
        report.generatedAndLocksSloc,
    );

    // Verify standalone-packages fallback ignores baseline scaffold credit cleanly
    const standalone = await analyzeDirectoryLoc(tmp, {
      scaffoldingMode: "standalone-packages",
    });
    assertEquals(standalone.cliScaffoldedSloc, 0);
    assertEquals(standalone.handDeltaSloc, 11); // 4 (deno.json) + 4 (src/app.ts) + 3 (src/handler.ts)
    assertEquals(standalone.generatedAndLocksSloc, 4);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("countLinesAndSloc ignores block and line comments consistently", () => {
  const { rawLines, sloc } = countLinesAndSloc(
    "example.rs",
    `// single line\n/*\n * block comment\n */\nlet x = 1;\n\nlet y = 2;\n`,
  );
  assertEquals(rawLines, 7);
  assertEquals(sloc, 2);
});

Deno.test("isGeneratedOrLockPath v2 detects tokens.json and nested .generated/ directories", () => {
  assertEquals(isGeneratedOrLockPath("tokens.json"), true);
  assertEquals(
    isGeneratedOrLockPath("apps/netscript-web/assets/tokens.json"),
    true,
  );
  assertEquals(isGeneratedOrLockPath("plugins/.generated/registry.ts"), true);
  assertEquals(isGeneratedOrLockPath(".generated/client.ts"), true);
  assertEquals(isGeneratedOrLockPath("generated/types.ts"), true);
  assertEquals(isGeneratedOrLockPath("services/s4-queues/src/main.ts"), false);
});

Deno.test("isDefaultWebUiPath matches only apps/*-web directories", () => {
  assertEquals(isDefaultWebUiPath("apps/netscript-web/routes/index.tsx"), true);
  assertEquals(isDefaultWebUiPath("nested/apps/demo-web/main.ts"), true);
  assertEquals(isDefaultWebUiPath("services/s4-queues/src/main.ts"), false);
  assertEquals(isDefaultWebUiPath("apps/netscript-api/main.ts"), false);
});

Deno.test("analyzeDirectoryLoc separates fullWorkspace and activeApiScope cleanly", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "loc-audit-v2-test-" });
  try {
    await Deno.mkdir(join(tmp, "plugins/.generated"), { recursive: true });
    await Deno.mkdir(join(tmp, "apps/netscript-web/routes"), {
      recursive: true,
    });
    await Deno.mkdir(join(tmp, "apps/netscript-web/assets"), {
      recursive: true,
    });
    await Deno.mkdir(join(tmp, "apps/netscript-web/islands"), {
      recursive: true,
    });
    await Deno.mkdir(join(tmp, "services/s4/src"), { recursive: true });

    await Deno.writeTextFile(
      join(tmp, "plugins/.generated/registry.ts"),
      `export const a = 1;\nexport const b = 2;\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "apps/netscript-web/routes/index.tsx"),
      `export default function Home() {\n  return <div>Home</div>;\n}\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "apps/netscript-web/assets/tokens.json"),
      `{"color":"blue"}\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "apps/netscript-web/README.md"),
      `# Default web readme\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "apps/netscript-web/islands/Counter.tsx"),
      `export function Counter() {\n  return 1;\n}\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "services/s4/src/main.ts"),
      `const port = 8000;\nconsole.log(port);\n`,
    );

    const baseline = await captureBaseline(tmp, ["netscript init --mode=full"]);
    // Harness metadata snapshot sitting inside workspace must never inflate LOC buckets
    await Deno.writeTextFile(
      join(tmp, "scaffold-baseline.json"),
      JSON.stringify(baseline, null, 2) + "\n",
    );

    // Edit backend service (+1 line) and edit one Web island (+1 line)
    await Deno.writeTextFile(
      join(tmp, "services/s4/src/main.ts"),
      `const port = 8000;\nconst mode = "api";\nconsole.log(port, mode);\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "apps/netscript-web/islands/Counter.tsx"),
      `export function Counter() {\n  const step = 2;\n  return step;\n}\n`,
    );

    const report = await analyzeDirectoryLoc(tmp, { baseline });

    // Backend main.ts: 1 shared ("const port = 8000;"), 2 edited/added -> handDelta=2, cli=1
    // Edited island Counter.tsx: 2 shared ("export function Counter() {", "}"), 2 edited/added -> handDelta=2, cli=2
    // Untouched index.tsx: cli=3
    // Generated: plugins/.generated/registry.ts (2) + assets/tokens.json (1) = 3
    assertEquals(report.fullWorkspace.handDeltaSloc, 4);
    assertEquals(report.fullWorkspace.cliScaffoldedSloc, 6);
    assertEquals(report.fullWorkspace.generatedAndLocksSloc, 3);
    assertEquals(report.fullWorkspace.totalCommittedSloc, 13);

    // activeApiScope excludes untouched index.tsx (3 cli) + tokens.json (1 gen) = 2 files, 4 SLOC
    // Keeps edited Counter.tsx and all backend/plugin code, ignoring README.md (docs_misc)
    assertEquals(report.activeApiScope.excludedUntouchedUiFiles, 2);
    assertEquals(report.activeApiScope.excludedUntouchedUiSloc, 4);
    assertEquals(report.activeApiScope.handDeltaSloc, 4);
    assertEquals(report.activeApiScope.cliScaffoldedSloc, 3);
    assertEquals(report.activeApiScope.generatedAndLocksSloc, 2);
    assertEquals(report.activeApiScope.totalCommittedSloc, 9);
    assertEquals(
      report.activeApiScope.totalCommittedSloc +
        report.activeApiScope.excludedUntouchedUiSloc,
      report.fullWorkspace.totalCommittedSloc,
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("excludeUntouchedUi=false preserves apps/*-web/ UI files in activeApiScope", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "loc-include-ui-test-" });
  try {
    await Deno.mkdir(join(tmp, "apps/netscript-web/routes"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(tmp, "apps/netscript-web/routes/index.tsx"),
      `export default function Home() {\n  return <div>Home</div>;\n}\n`,
    );
    const baseline = await captureBaseline(tmp, ["netscript ui:init"]);
    const included = await analyzeDirectoryLoc(tmp, {
      baseline,
      excludeUntouchedUi: false,
    });
    assertEquals(included.activeApiScope.excludedUntouchedUiFiles, 0);
    assertEquals(included.activeApiScope.excludedUntouchedUiSloc, 0);
    assertEquals(included.activeApiScope.cliScaffoldedSloc, 3);
    assertEquals(
      included.activeApiScope.totalCommittedSloc,
      included.fullWorkspace.totalCommittedSloc,
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("countLinesAndSloc handles Razor/ERB HTML comments and lockfiles", () => {
  assertEquals(
    countLinesAndSloc(
      "Components/Feed.razor",
      `<!-- header -->\n<div>@Title</div>\n@code {\n  // C# note\n  private int Count = 1;\n}\n`,
    ).sloc,
    4,
  );
  assertEquals(isGeneratedOrLockPath("pnpm-lock.yaml"), true);
  assertEquals(isGeneratedOrLockPath("packages.lock.json"), true);
});

Deno.test("runWaveAudit supports wave2 (include-ui on S1 stacks) and wave3 (exclude-untouched-ui + skipped)", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "loc-wave2-wave3-test-" });
  try {
    // --- Wave 2 fixture ---
    const wave2Root = join(tmp, "wave2");
    const w2Out = join(tmp, "out-wave2");

    const w2Ns = join(wave2Root, "netscript");
    await Deno.mkdir(join(w2Ns, "apps/netscript-web/routes"), {
      recursive: true,
    });
    await Deno.mkdir(join(w2Ns, "apps/netscript-web/assets"), {
      recursive: true,
    });
    await Deno.mkdir(join(w2Ns, "services/s2-bff/src"), { recursive: true });
    await Deno.writeTextFile(
      join(w2Ns, "apps/netscript-web/routes/index.tsx"),
      `export default function Home() {\n  return <div>Home</div>;\n}\n`,
    );
    await Deno.writeTextFile(
      join(w2Ns, "apps/netscript-web/assets/tokens.json"),
      `{"a":1}\n`,
    );
    await Deno.writeTextFile(
      join(w2Ns, "services/s2-bff/src/main.ts"),
      `const port = 8000;\n`,
    );
    const w2Base = await captureBaseline(w2Ns, [
      "netscript init",
      "netscript ui:init",
    ]);
    await Deno.writeTextFile(
      join(w2Ns, "scaffold-baseline.json"),
      JSON.stringify(w2Base, null, 2) + "\n",
    );
    await Deno.writeTextFile(
      join(w2Ns, "services/s2-bff/src/main.ts"),
      `const port = 8000;\nexport const bff = true;\n`,
    );

    const w2Encore = join(wave2Root, "encore");
    await Deno.mkdir(join(w2Encore, "tracks/s2-bff"), { recursive: true });
    await Deno.mkdir(join(w2Encore, "apps/unused-web"), { recursive: true });
    await Deno.writeTextFile(
      join(w2Encore, "tracks/s2-bff/api.ts"),
      `export const ok = true;\n`,
    );
    await Deno.writeTextFile(
      join(w2Encore, "apps/unused-web/index.tsx"),
      `export const unused = true;\n`,
    );
    const w2EncoreBase = await captureBaseline(w2Encore, ["encore init"]);
    await Deno.writeTextFile(
      join(w2Encore, "scaffold-baseline.json"),
      JSON.stringify(w2EncoreBase, null, 2) + "\n",
    );

    const w2Res = await runWaveAudit("wave2", w2Out, wave2Root);
    assertEquals(
      w2Res.audits.map((a) => a.stack),
      ["netscript", "encore"],
    );
    assertEquals(w2Res.skipped, [
      "nextjs",
      "rails",
      "dotnet-blazor",
      "laravel-rust",
      "nestjs",
    ]);

    const ns2 = w2Res.audits.find((a) => a.stack === "netscript")!;
    assertEquals(ns2.activeScopePolicy, "include-ui");
    assertEquals(ns2.report.activeApiScope.excludedUntouchedUiFiles, 0);
    assertEquals(ns2.report.activeApiScope.cliScaffoldedSloc, 4);
    assertEquals(ns2.report.activeApiScope.handDeltaSloc, 1);
    assertEquals(Boolean(ns2.trackBreakdown?.["apps/netscript-web"]), true);
    assertEquals(Boolean(ns2.trackBreakdown?.["services/s2-bff"]), true);

    const enc2 = w2Res.audits.find((a) => a.stack === "encore")!;
    assertEquals(enc2.activeScopePolicy, "exclude-untouched-ui");
    assertEquals(enc2.report.activeApiScope.excludedUntouchedUiFiles, 1);
    assertEquals(enc2.report.activeApiScope.excludedUntouchedUiSloc, 1);
    assertEquals(Boolean(enc2.trackBreakdown?.["tracks/s2-bff"]), true);

    const w2Json = JSON.parse(
      await Deno.readTextFile(join(w2Out, "loc-audit.json")),
    );
    assertEquals(w2Json.preset, "wave2");

    // --- Wave 3 fixture ---
    const wave3Root = join(tmp, "wave3");
    const w3Out = join(tmp, "out-wave3");
    const w3Ns = join(wave3Root, "netscript");
    await Deno.mkdir(join(w3Ns, "apps/netscript-web/routes"), {
      recursive: true,
    });
    await Deno.mkdir(join(w3Ns, "sagas"), { recursive: true });
    await Deno.mkdir(join(w3Ns, "triggers"), { recursive: true });
    await Deno.mkdir(join(w3Ns, "services/s3-sagas/src"), { recursive: true });
    await Deno.writeTextFile(
      join(w3Ns, "apps/netscript-web/routes/index.tsx"),
      `export default function Home() {\n  return <div>Home</div>;\n}\n`,
    );
    await Deno.writeTextFile(
      join(w3Ns, "sagas/mod.ts"),
      `export const s = 1;\n`,
    );
    await Deno.writeTextFile(
      join(w3Ns, "triggers/mod.ts"),
      `export const t = 1;\n`,
    );
    await Deno.writeTextFile(
      join(w3Ns, "services/s3-sagas/src/main.ts"),
      `const x = 1;\n`,
    );
    const w3Base = await captureBaseline(w3Ns, [
      "netscript init",
      "netscript plugin install sagas",
    ]);
    await Deno.writeTextFile(
      join(w3Ns, "scaffold-baseline.json"),
      JSON.stringify(w3Base, null, 2) + "\n",
    );
    await Deno.writeTextFile(
      join(w3Ns, "services/s3-sagas/src/main.ts"),
      `const x = 1;\nconst y = 2;\n`,
    );

    const w3Res = await runWaveAudit("wave3", w3Out, wave3Root);
    assertEquals(w3Res.audits.map((a) => a.stack), ["netscript"]);
    assertEquals(w3Res.skipped, ["encore", "nestjs", "laravel-rust"]);

    const ns3 = w3Res.audits[0]!;
    assertEquals(ns3.activeScopePolicy, "exclude-untouched-ui");
    assertEquals(ns3.report.activeApiScope.excludedUntouchedUiFiles, 1);
    assertEquals(ns3.report.activeApiScope.excludedUntouchedUiSloc, 3);
    assertEquals(ns3.report.activeApiScope.handDeltaSloc, 1);
    assertEquals(ns3.report.activeApiScope.cliScaffoldedSloc, 3);
    assertEquals(Boolean(ns3.trackBreakdown?.["sagas"]), true);
    assertEquals(Boolean(ns3.trackBreakdown?.["triggers"]), true);
    assertEquals(Boolean(ns3.trackBreakdown?.["apps/netscript-web"]), false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
