import { assertEquals, assertThrows } from "jsr:@std/assert@^1";
import { join } from "jsr:@std/path@^1";
import {
  aggregateTrials,
  computeUsdCost,
  PINNED_MODEL_RATES,
  validateToolingCompliance,
} from "./grader.ts";

Deno.test("computeUsdCost calculates uncached, cached-read, and output USD deterministically", () => {
  const cost = computeUsdCost(
    {
      model: "claude-opus-4-8",
      uncachedInputTokens: 200_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 40_000,
    },
    PINNED_MODEL_RATES,
  );
  // 0.2M * $5 + 1.0M * $0.5 + 0.04M * $25 = 1.0 + 0.5 + 1.0 = $2.50
  assertEquals(cost.uncachedInputUsd, 1.0);
  assertEquals(cost.cacheReadUsd, 0.5);
  assertEquals(cost.outputUsd, 1.0);
  assertEquals(cost.totalUsd, 2.5);
});

Deno.test("computeUsdCost rejects unconfigured model unless allowUnpriced is enabled", () => {
  assertThrows(() =>
    computeUsdCost(
      {
        model: "unknown-model-x",
        uncachedInputTokens: 1000,
        cacheReadTokens: 2000,
        outputTokens: 500,
      },
      PINNED_MODEL_RATES,
      false,
    )
  );
  const unpriced = computeUsdCost(
    {
      model: "unknown-model-x",
      uncachedInputTokens: 1000,
      cacheReadTokens: 2000,
      outputTokens: 500,
    },
    PINNED_MODEL_RATES,
    true,
  );
  assertEquals(unpriced.totalUsd, null);
});

Deno.test("validateToolingCompliance enforces NetScript CLI + MCP logging", () => {
  const failNoMcp = validateToolingCompliance({
    framework: "netscript",
    cliInvocations: 4,
    mcpCalls: 0,
  });
  assertEquals(failNoMcp.compliant, false);

  const failNoCli = validateToolingCompliance({
    framework: "netscript",
    cliInvocations: 0,
    mcpCalls: 3,
  });
  assertEquals(failNoCli.compliant, false);

  const passNetScript = validateToolingCompliance({
    framework: "netscript",
    cliInvocations: 5,
    mcpCalls: 4,
  });
  assertEquals(passNetScript.compliant, true);

  const passLaravelRust = validateToolingCompliance({
    framework: "laravel-rust",
    cliInvocations: 6,
    mcpCalls: 0,
  });
  assertEquals(passLaravelRust.compliant, true);
});

Deno.test("aggregateTrials summarizes 3-bucket LOC, CLI/MCP telemetry, and USD cost cleanly", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "grader-agg-test-" });
  try {
    const trialPath = join(tmp, "trial-1.json");
    const outDir = join(tmp, "out");
    await Deno.writeTextFile(
      trialPath,
      JSON.stringify({
        framework: "netscript",
        task: "greenfield",
        model: "claude-sonnet-5",
        passed: 11,
        total: 11,
        wallSeconds: 180,
        assistantTurns: 22,
        toolCalls: 45,
        cliInvocations: 6,
        mcpCalls: 4,
        scaffoldingMode: "cli-scaffolded",
        handDeltaSloc: 420,
        cliScaffoldedSloc: 1200,
        generatedAndLocksSloc: 9500,
        uncachedInputTokens: 100_000,
        cacheReadTokens: 1_000_000,
        outputTokens: 20_000,
      }),
    );

    const agg = await aggregateTrials({
      trialFiles: [trialPath],
      ratesMap: PINNED_MODEL_RATES,
      allowUnpriced: false,
      outDir,
    });
    assertEquals(agg.trialCount, 1);
    assertEquals(agg.summaries.length, 1);
    const s = agg.summaries[0];
    assertEquals(s.scaffoldingMode, "cli-scaffolded");
    assertEquals(s.toolingCompliantCount, 1);
    assertEquals(s.cliInvocations?.median, 6);
    assertEquals(s.mcpCalls?.median, 4);
    assertEquals(s.handDeltaSloc?.median, 420);
    assertEquals(s.cliScaffoldedSloc?.median, 1200);
    assertEquals(s.generatedAndLocksSloc?.median, 9500);
    // 0.1M * $3 + 1.0M * $0.3 + 0.02M * $15 = 0.3 + 0.3 + 0.3 = $0.90
    assertEquals(s.usdCost?.median, 0.9);
    const md = await Deno.readTextFile(join(outDir, "summary.md"));
    assertEquals(md.includes("cli-scaffolded"), true);
    assertEquals(md.includes("Hand Delta Med"), true);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
