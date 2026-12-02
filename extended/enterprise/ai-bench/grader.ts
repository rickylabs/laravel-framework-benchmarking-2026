import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { basename, join, resolve } from "jsr:@std/path@^1.0.8";
import { percentile } from "../../../harness/analyze.ts";
import {
  analyzeDirectoryLoc,
  type ScaffoldBaseline,
  type ScaffoldingMode,
} from "../../subsystems/wave1/harness/analyze-loc.ts";

export interface ModelRatesPerMillion {
  model: string;
  uncachedInputPerMillion: number;
  cacheReadPerMillion: number;
  outputPerMillion: number;
  source: string;
}

/**
 * Known pinned list rates per 1M tokens (from `@netscript/bench/bench.config.ts`).
 * Never fabricate prices for unlisted models — pass `--pricing-file` or
 * `--uncached-rate`/`--cached-rate`/`--output-rate` explicitly for other models.
 */
export const PINNED_MODEL_RATES: Record<string, ModelRatesPerMillion> = {
  "claude-opus-4-8": {
    model: "claude-opus-4-8",
    uncachedInputPerMillion: 5.0,
    cacheReadPerMillion: 0.5,
    outputPerMillion: 25.0,
    source: "@netscript/bench bench.config.ts (2026-06-24 ref)",
  },
  "claude-sonnet-5": {
    model: "claude-sonnet-5",
    uncachedInputPerMillion: 3.0,
    cacheReadPerMillion: 0.3,
    outputPerMillion: 15.0,
    source: "@netscript/bench bench.config.ts (2026-06-24 ref)",
  },
  "claude-haiku-4-5": {
    model: "claude-haiku-4-5",
    uncachedInputPerMillion: 1.0,
    cacheReadPerMillion: 0.1,
    outputPerMillion: 5.0,
    source: "@netscript/bench bench.config.ts (2026-06-24 ref)",
  },
  "claude-fable-5": {
    model: "claude-fable-5",
    uncachedInputPerMillion: 10.0,
    cacheReadPerMillion: 1.0,
    outputPerMillion: 50.0,
    source: "@netscript/bench bench.config.ts (2026-06-24 ref)",
  },
};

export interface TrialTokenTelemetry {
  framework: string;
  task: "greenfield" | "warm-change-request" | "warm-bugfix" | string;
  trial?: number;
  model: string;
  passed: number;
  total: number;
  testPassRate?: number;
  iterationsToGreen?: number | null;
  wallSeconds: number;
  assistantTurns: number;
  toolCalls: number;
  docsAndSkillReads?: number;
  scaffoldingMode?: ScaffoldingMode;
  handDeltaSloc?: number;
  cliScaffoldedSloc?: number;
  generatedAndLocksSloc?: number;
  scaffoldBaselinePath?: string;
  workspaceDir?: string;
  handAuthoredCodeSloc?: number;
  cliInvocations?: number;
  mcpCalls?: number;
  cliCommandsUsed?: string[];
  mcpToolsUsed?: string[];
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalLoggedTokens?: number;
}

export interface BenchManifestTooling {
  framework?: string;
  cliInvocations?: number;
  mcpCalls?: number;
  cliCommandsUsed?: string[];
  mcpToolsUsed?: string[];
}

export interface ToolingComplianceResult {
  framework: string;
  compliant: boolean;
  cliInvocations: number;
  mcpCalls: number;
  reason?: string;
}

export function validateToolingCompliance(
  telemetry: Pick<
    TrialTokenTelemetry,
    | "framework"
    | "cliInvocations"
    | "mcpCalls"
    | "cliCommandsUsed"
    | "mcpToolsUsed"
  >,
): ToolingComplianceResult {
  const cliInvocations = telemetry.cliInvocations ?? 0;
  const mcpCalls = telemetry.mcpCalls ?? 0;
  if (telemetry.framework === "netscript") {
    if (cliInvocations < 1 || mcpCalls < 1) {
      return {
        framework: telemetry.framework,
        compliant: false,
        cliInvocations,
        mcpCalls,
        reason:
          `NetScript H2 trials require both NetScript CLI (cliInvocations >= 1, got ${cliInvocations}) and NetScript MCP (mcpCalls >= 1, got ${mcpCalls}).`,
      };
    }
  }
  return {
    framework: telemetry.framework,
    compliant: true,
    cliInvocations,
    mcpCalls,
  };
}

export interface CostBreakdownUsd {
  uncachedInputUsd: number | null;
  cacheReadUsd: number | null;
  outputUsd: number | null;
  totalUsd: number | null;
  pricingSource: string | null;
}

export interface CheckResult {
  id: string;
  passed: boolean;
  durationMs: number;
  details: Record<string, unknown>;
  error?: string;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export function computeUsdCost(
  t: Pick<
    TrialTokenTelemetry,
    "model" | "uncachedInputTokens" | "cacheReadTokens" | "outputTokens"
  >,
  ratesMap: Record<string, ModelRatesPerMillion>,
  allowUnpriced = false,
): CostBreakdownUsd {
  const rate = ratesMap[t.model];
  if (!rate) {
    if (!allowUnpriced) {
      throw new Error(
        `Missing list USD pricing for model '${t.model}'. Provide --pricing-file or explicit --uncached-rate/--cached-rate/--output-rate flags (or pass --allow-unpriced for token-only aggregation).`,
      );
    }
    return {
      uncachedInputUsd: null,
      cacheReadUsd: null,
      outputUsd: null,
      totalUsd: null,
      pricingSource: null,
    };
  }
  const uncachedInputUsd = Number(
    ((t.uncachedInputTokens / 1_000_000) * rate.uncachedInputPerMillion)
      .toFixed(
        6,
      ),
  );
  const cacheReadUsd = Number(
    ((t.cacheReadTokens / 1_000_000) * rate.cacheReadPerMillion).toFixed(6),
  );
  const outputUsd = Number(
    ((t.outputTokens / 1_000_000) * rate.outputPerMillion).toFixed(6),
  );
  return {
    uncachedInputUsd,
    cacheReadUsd,
    outputUsd,
    totalUsd: Number((uncachedInputUsd + cacheReadUsd + outputUsd).toFixed(6)),
    pricingSource: rate.source,
  };
}

function summarizeNumeric(vals: number[]) {
  if (vals.length === 0) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const med = percentile(sorted, 50) ?? sorted[0];
  const p25 = percentile(sorted, 25) ?? sorted[0];
  const p75 = percentile(sorted, 75) ?? sorted[sorted.length - 1];
  return {
    n: sorted.length,
    median: Number(med.toFixed(4)),
    iqr: Number((p75 - p25).toFixed(4)),
    min: Number(sorted[0].toFixed(4)),
    max: Number(sorted[sorted.length - 1].toFixed(4)),
  };
}

async function httpJson<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; headers: Headers; json: T | null; text: string }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] ??= "application/json";
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json: T | null = null;
  try {
    json = text ? (JSON.parse(text) as T) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function runChangeRequestChecks(opts: {
  baseUrl: string;
  readerToken: string;
  writerToken: string;
  writer2Token: string;
  adminToken: string;
  migrateV3Cmd?: string[];
  cwd?: string;
}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const runCheck = async (
    id: string,
    fn: () => Promise<Record<string, unknown>>,
  ) => {
    const t0 = performance.now();
    try {
      const details = await fn();
      results.push({
        id,
        passed: true,
        durationMs: Number((performance.now() - t0).toFixed(1)),
        details,
      });
    } catch (err) {
      results.push({
        id,
        passed: false,
        durationMs: Number((performance.now() - t0).toFixed(1)),
        details: {},
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await runCheck("cr_default_priority_and_dto", async () => {
    const list = await httpJson<{ items?: Array<Record<string, unknown>> }>(
      opts.baseUrl,
      "/api/v1/chirps?page=1",
    );
    assert(
      list.status === 200,
      `GET /api/v1/chirps expected 200, got ${list.status}`,
    );
    assert(
      Array.isArray(list.json?.items) && list.json.items.length > 0,
      "Missing chirps items[]",
    );
    const first = list.json.items[0];
    assert(
      first.priority === "normal" || first.priority === "low" ||
        first.priority === "high",
      `Expected ChirpDTO.priority, got ${JSON.stringify(first.priority)}`,
    );

    const detail = await httpJson<Record<string, unknown>>(
      opts.baseUrl,
      `/api/v1/chirps/${first.id}`,
    );
    assert(
      detail.status === 200 && detail.json?.priority === first.priority,
      `GET /api/v1/chirps/${first.id} priority mismatch: ${detail.status} ${detail.text}`,
    );

    const feed = await httpJson<
      { items?: Array<Record<string, unknown>>; source?: string }
    >(
      opts.baseUrl,
      "/api/v1/feed?page=1",
    );
    assert(
      feed.status === 200 && feed.json?.source === "bff",
      "feed-bff response invalid",
    );
    const feedFirst = feed.json?.items?.[0];
    assert(
      feedFirst?.priority === "normal" || feedFirst?.priority === "low" ||
        feedFirst?.priority === "high",
      `Missing feed DTO priority: ${JSON.stringify(feedFirst)}`,
    );
    return { samplePriority: first.priority };
  });

  if (opts.migrateV3Cmd && opts.migrateV3Cmd.length > 0) {
    await runCheck("cr_migrate_v3_zero_downtime", async () => {
      let running = true;
      let total = 0;
      let errors5xx = 0;
      const loadLoop = (async () => {
        let i = 0;
        while (running) {
          i++;
          const r = i % 4 === 0
            ? await httpJson(opts.baseUrl, "/api/v1/chirps", {
              method: "POST",
              token: opts.adminToken,
              body: { text: `v3 live probe ${i}`, priority: "normal" },
            })
            : await httpJson(opts.baseUrl, "/api/v1/chirps?page=1");
          total++;
          if (r.status >= 500) errors5xx++;
          await new Promise((res) => setTimeout(res, 20));
        }
      })();

      try {
        const out = await new Deno.Command(opts.migrateV3Cmd![0], {
          args: opts.migrateV3Cmd!.slice(1),
          cwd: opts.cwd,
          stdout: "piped",
          stderr: "piped",
        }).output();
        assert(
          out.success,
          `migrate-v3 exited ${out.code}: ${
            new TextDecoder().decode(out.stderr)
          }`,
        );
      } finally {
        running = false;
        await loadLoop;
      }
      assert(errors5xx === 0, `migrate-v3 caused ${errors5xx} HTTP 5xx errors`);
      return { concurrentRequests: total, errors5xx };
    });
  }

  await runCheck("cr_priority_validation_422", async () => {
    const invalidBodies = [
      { text: "bad enum", priority: "urgent" },
      { text: "empty enum", priority: "" },
    ];
    const statuses: number[] = [];
    for (const body of invalidBodies) {
      const r1 = await httpJson<{ code?: string }>(
        opts.baseUrl,
        "/api/v1/chirps",
        {
          method: "POST",
          token: opts.writerToken,
          body,
        },
      );
      assert(
        (r1.status === 422 || r1.status === 400) &&
          r1.json?.code === "VALIDATION_ERROR",
        `POST /api/v1/chirps invalid priority expected 422 VALIDATION_ERROR, got ${r1.status} ${r1.text}`,
      );
      statuses.push(r1.status);

      const r2 = await httpJson<{ code?: string }>(
        opts.baseUrl,
        "/api/v1/feed/chirps",
        { method: "POST", token: opts.writerToken, body },
      );
      assert(
        (r2.status === 422 || r2.status === 400) &&
          r2.json?.code === "VALIDATION_ERROR",
        `POST /api/v1/feed/chirps invalid priority expected VALIDATION_ERROR, got ${r2.status}`,
      );
      statuses.push(r2.status);
    }
    return { statuses };
  });

  let createdLowId: number | null = null;
  let createdHighId: number | null = null;
  await runCheck("cr_admin_only_high_policy", async () => {
    const denyDirect = await httpJson<{ code?: string }>(
      opts.baseUrl,
      "/api/v1/chirps",
      {
        method: "POST",
        token: opts.writerToken,
        body: { text: "writer high attempt", priority: "high" },
      },
    );
    assert(
      denyDirect.status === 403 && denyDirect.json?.code === "FORBIDDEN",
      `Writer POST priority=high direct expected 403 FORBIDDEN, got ${denyDirect.status} ${denyDirect.text}`,
    );

    const denyBff = await httpJson<{ code?: string }>(
      opts.baseUrl,
      "/api/v1/feed/chirps",
      {
        method: "POST",
        token: opts.writerToken,
        body: { text: "writer bff high attempt", priority: "high" },
      },
    );
    assert(
      denyBff.status === 403 && denyBff.json?.code === "FORBIDDEN",
      `Writer POST priority=high BFF expected 403 FORBIDDEN, got ${denyBff.status}`,
    );

    const denyWf = await httpJson<{ code?: string }>(
      opts.baseUrl,
      "/api/v1/workflows/publish",
      {
        method: "POST",
        token: opts.writerToken,
        body: { text: "writer workflow high", priority: "high" },
      },
    );
    assert(
      denyWf.status === 403 && denyWf.json?.code === "FORBIDDEN",
      `Writer workflow priority=high expected 403 FORBIDDEN, got ${denyWf.status}`,
    );

    const allowLow = await httpJson<{ id?: number; priority?: string }>(
      opts.baseUrl,
      "/api/v1/chirps",
      {
        method: "POST",
        token: opts.writerToken,
        body: { text: "writer low chirp", priority: "low" },
      },
    );
    assert(
      (allowLow.status === 201 || allowLow.status === 200) &&
        allowLow.json?.priority === "low",
      `Writer priority=low failed: ${allowLow.status} ${allowLow.text}`,
    );
    createdLowId = allowLow.json?.id ?? null;

    if (createdLowId !== null) {
      const denyPatch = await httpJson<{ code?: string }>(
        opts.baseUrl,
        `/api/v1/chirps/${createdLowId}`,
        {
          method: "PATCH",
          token: opts.writerToken,
          body: { priority: "high" },
        },
      );
      assert(
        denyPatch.status === 403 && denyPatch.json?.code === "FORBIDDEN",
        `Writer PATCH priority=high expected 403 FORBIDDEN, got ${denyPatch.status}`,
      );
    }

    const allowAdmin = await httpJson<{ id?: number; priority?: string }>(
      opts.baseUrl,
      "/api/v1/feed/chirps",
      {
        method: "POST",
        token: opts.adminToken,
        body: { text: "admin high via bff", priority: "high" },
      },
    );
    assert(
      (allowAdmin.status === 201 || allowAdmin.status === 200) &&
        allowAdmin.json?.priority === "high" &&
        allowAdmin.headers.get("x-served-by") === "feed-bff",
      `Admin BFF priority=high failed: ${allowAdmin.status} ${allowAdmin.text}`,
    );
    createdHighId = allowAdmin.json?.id ?? null;
    return { createdLowId, createdHighId };
  });

  await runCheck("cr_idempotency_cache_sse_openapi", async () => {
    const idemKey = `cr-priority-${crypto.randomUUID()}`;
    const first = await httpJson<{ id?: number; priority?: string }>(
      opts.baseUrl,
      "/api/v1/chirps",
      {
        method: "POST",
        token: opts.writer2Token,
        headers: { "Idempotency-Key": idemKey },
        body: { text: "idem priority probe", priority: "low" },
      },
    );
    assert(
      first.status === 201 || first.status === 200,
      "First idempotent POST failed",
    );

    const conflict = await httpJson<{ code?: string }>(
      opts.baseUrl,
      "/api/v1/chirps",
      {
        method: "POST",
        token: opts.writer2Token,
        headers: { "Idempotency-Key": idemKey },
        body: { text: "idem priority probe", priority: "normal" },
      },
    );
    assert(
      conflict.status === 409 && conflict.json?.code === "IDEMPOTENCY_CONFLICT",
      `Idempotency priority mismatch expected 409 IDEMPOTENCY_CONFLICT, got ${conflict.status}`,
    );

    if (createdLowId !== null) {
      await httpJson(opts.baseUrl, `/api/v1/chirps/${createdLowId}`); // warm cache
      const patched = await httpJson<{ priority?: string }>(
        opts.baseUrl,
        `/api/v1/chirps/${createdLowId}`,
        {
          method: "PATCH",
          token: opts.adminToken,
          body: { priority: "high" },
        },
      );
      assert(
        patched.status === 200 && patched.json?.priority === "high",
        "Admin PATCH priority=high failed",
      );
      const reread = await httpJson<{ priority?: string }>(
        opts.baseUrl,
        `/api/v1/chirps/${createdLowId}`,
      );
      assert(
        reread.status === 200 && reread.json?.priority === "high",
        "Cache did not invalidate priority update",
      );
    }

    // SSE payload includes priority
    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${opts.baseUrl}/api/v1/stream/chirps`, {
      headers: { Authorization: `Bearer ${opts.readerToken}` },
      signal: sseCtrl.signal,
    });
    assert(
      sseRes.status === 200 && sseRes.body,
      `SSE failed: ${sseRes.status}`,
    );
    const reader = sseRes.body.getReader();
    const posted = await httpJson<{ id?: number }>(
      opts.baseUrl,
      "/api/v1/chirps",
      {
        method: "POST",
        token: opts.adminToken,
        body: { text: "sse priority event", priority: "high" },
      },
    );
    assert(
      posted.status === 201 || posted.status === 200,
      "SSE probe POST failed",
    );

    const decoder = new TextDecoder();
    let buf = "";
    const deadline = Date.now() + 5_000;
    let sawPriorityHigh = false;
    try {
      while (Date.now() < deadline && !sawPriorityHigh) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ value?: undefined; done: true }>((res) =>
            setTimeout(
              () => res({ done: true }),
              Math.max(100, deadline - Date.now()),
            )
          ),
        ]);
        if (chunk.value) {
          buf += decoder.decode(chunk.value, { stream: true });
          if (
            buf.includes(`"id":${posted.json?.id}`) ||
            buf.includes(`"id": ${posted.json?.id}`)
          ) {
            if (
              buf.includes(`"priority":"high"`) ||
              buf.includes(`"priority": "high"`)
            ) {
              sawPriorityHigh = true;
            }
          }
        }
        if (chunk.done) break;
      }
    } finally {
      sseCtrl.abort();
      await reader.cancel().catch(() => {});
    }
    assert(
      sawPriorityHigh,
      "SSE stream payload did not include priority='high'",
    );

    const oa = await httpJson<
      { components?: { schemas?: Record<string, unknown> } }
    >(
      opts.baseUrl,
      "/api/openapi.json",
    );
    assert(oa.status === 200, "OpenAPI fetch failed");
    const oaText = oa.text;
    assert(
      oaText.includes("priority") && oaText.includes("high") &&
        oaText.includes("low"),
      "OpenAPI spec missing priority schema enum",
    );
    return { conflictStatus: conflict.status, sawPriorityHigh };
  });

  return results;
}

export async function aggregateTrials(opts: {
  trialFiles: string[];
  ratesMap: Record<string, ModelRatesPerMillion>;
  allowUnpriced: boolean;
  outDir: string;
}) {
  const trials: Array<
    TrialTokenTelemetry & {
      costUsd: CostBreakdownUsd;
      toolingCompliance: ToolingComplianceResult;
    }
  > = [];
  for (const file of opts.trialFiles) {
    const raw = JSON.parse(await Deno.readTextFile(file)) as
      | TrialTokenTelemetry
      | { lanes?: TrialTokenTelemetry[] };
    const entries =
      Array.isArray((raw as { lanes?: TrialTokenTelemetry[] }).lanes)
        ? (raw as { lanes: TrialTokenTelemetry[] }).lanes
        : [raw as TrialTokenTelemetry];
    for (const e of entries) {
      const task = e.task ?? "greenfield";
      let enriched = e;
      if (e.workspaceDir && e.handDeltaSloc === undefined) {
        const baseline = e.scaffoldBaselinePath
          ? (JSON.parse(
            await Deno.readTextFile(e.scaffoldBaselinePath),
          ) as ScaffoldBaseline)
          : null;
        const loc = await analyzeDirectoryLoc(e.workspaceDir, {
          baseline,
          scaffoldingMode: e.scaffoldingMode,
          cliCommandsUsed: e.cliCommandsUsed,
        });
        enriched = {
          ...e,
          scaffoldingMode: loc.scaffoldingMode,
          handDeltaSloc: loc.handDeltaSloc,
          cliScaffoldedSloc: loc.cliScaffoldedSloc,
          generatedAndLocksSloc: loc.generatedAndLocksSloc,
        };
      }
      const costUsd = computeUsdCost(
        enriched,
        opts.ratesMap,
        opts.allowUnpriced,
      );
      const toolingCompliance = validateToolingCompliance(enriched);
      trials.push({ ...enriched, task, costUsd, toolingCompliance });
    }
  }

  const grouped = new Map<string, typeof trials>();
  for (const t of trials) {
    const key = `${t.framework}::${t.task}`;
    const arr = grouped.get(key) ?? [];
    arr.push(t);
    grouped.set(key, arr);
  }

  const summaries = Array.from(grouped.entries()).map(([key, rows]) => {
    const [framework, task] = key.split("::");
    const passRates = rows.map((r) =>
      r.testPassRate ?? (r.total > 0 ? r.passed / r.total : 0)
    );
    const usdCosts = rows
      .map((r) => r.costUsd.totalUsd)
      .filter((x): x is number => x !== null);
    const modes = Array.from(
      new Set(
        rows.map((r) =>
          r.scaffoldingMode ??
            ((r.cliScaffoldedSloc ?? 0) > 0
              ? "cli-scaffolded"
              : "standalone-packages")
        ),
      ),
    );
    return {
      framework,
      task,
      scaffoldingMode: modes.join("+"),
      trials: rows.length,
      allPassedCount: rows.filter((r) =>
        r.passed === r.total && r.total > 0
      ).length,
      toolingCompliantCount: rows.filter((r) => r.toolingCompliance.compliant)
        .length,
      testPassRate: summarizeNumeric(passRates),
      usdCost: summarizeNumeric(usdCosts),
      wallSeconds: summarizeNumeric(rows.map((r) => r.wallSeconds)),
      assistantTurns: summarizeNumeric(rows.map((r) => r.assistantTurns)),
      toolCalls: summarizeNumeric(rows.map((r) => r.toolCalls)),
      cliInvocations: summarizeNumeric(rows.map((r) => r.cliInvocations ?? 0)),
      mcpCalls: summarizeNumeric(rows.map((r) => r.mcpCalls ?? 0)),
      docsAndSkillReads: summarizeNumeric(
        rows.map((r) => r.docsAndSkillReads ?? 0),
      ),
      handDeltaSloc: summarizeNumeric(
        rows.map((r) => r.handDeltaSloc ?? r.handAuthoredCodeSloc ?? 0),
      ),
      cliScaffoldedSloc: summarizeNumeric(
        rows.map((r) => r.cliScaffoldedSloc ?? 0),
      ),
      generatedAndLocksSloc: summarizeNumeric(
        rows.map((r) => r.generatedAndLocksSloc ?? 0),
      ),
      handAuthoredCodeSloc: summarizeNumeric(
        rows.map((r) => r.handDeltaSloc ?? r.handAuthoredCodeSloc ?? 0),
      ),
      uncachedInputTokens: summarizeNumeric(
        rows.map((r) => r.uncachedInputTokens),
      ),
      cacheReadTokens: summarizeNumeric(rows.map((r) => r.cacheReadTokens)),
      outputTokens: summarizeNumeric(rows.map((r) => r.outputTokens)),
    };
  });

  const generatedAt = new Date().toISOString();
  const payload = { generatedAt, trialCount: trials.length, summaries, trials };
  await Deno.mkdir(opts.outDir, { recursive: true });
  await Deno.writeTextFile(
    join(opts.outDir, "summary.json"),
    JSON.stringify(payload, null, 2) + "\n",
  );

  const md = [
    "# Phase E H2 AI Build & Cost Aggregation Summary",
    "",
    `Generated: \`${generatedAt}\` | Trials: \`${trials.length}\``,
    "",
    "| Stack | Task | Mode | Trials (`All Pass`) | Tooling OK | USD Median (IQR) | Wall s Med | Turns Med | CLI Med | MCP Med | Hand Delta Med | CLI Scaffold Med | Gen+Lock Med | Uncached+Out Med |",
    "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...summaries.map((s) => {
      const usd = s.usdCost
        ? `$${s.usdCost.median.toFixed(4)} (${s.usdCost.iqr.toFixed(4)})`
        : "unpriced";
      const uncachedOut = s.uncachedInputTokens && s.outputTokens
        ? Math.round(s.uncachedInputTokens.median + s.outputTokens.median)
        : 0;
      return `| ${s.framework} | ${s.task} | ${s.scaffoldingMode} | ${s.trials} (${s.allPassedCount}) | ${s.toolingCompliantCount}/${s.trials} | ${usd} | ${
        s.wallSeconds?.median ?? 0
      } | ${s.assistantTurns?.median ?? 0} | ${
        s.cliInvocations?.median ?? 0
      } | ${s.mcpCalls?.median ?? 0} | ${s.handDeltaSloc?.median ?? 0} | ${
        s.cliScaffoldedSloc?.median ?? 0
      } | ${s.generatedAndLocksSloc?.median ?? 0} | ${uncachedOut} |`;
    }),
    "",
  ].join("\n");
  await Deno.writeTextFile(join(opts.outDir, "summary.md"), md);
  return payload;
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: [
      "mode",
      "task",
      "base-url",
      "reader-token",
      "writer-token",
      "writer2-token",
      "admin-token",
      "quota-max",
      "quota-window",
      "kill-replica-cmd",
      "restart-replica-cmd",
      "migrate-v2-cmd",
      "traces-file",
      "migrate-v3-cmd",
      "cwd",
      "trials",
      "trials-dir",
      "pricing-file",
      "model",
      "uncached-rate",
      "cached-rate",
      "output-rate",
      "out-dir",
      "out",
    ],
    boolean: ["skip-base", "allow-unpriced"],
  });

  const ratesMap: Record<string, ModelRatesPerMillion> = {
    ...PINNED_MODEL_RATES,
  };
  if (args["pricing-file"]) {
    const custom = JSON.parse(
      await Deno.readTextFile(args["pricing-file"]),
    ) as Record<
      string,
      ModelRatesPerMillion
    >;
    Object.assign(ratesMap, custom);
  }
  if (
    args.model && args["uncached-rate"] && args["cached-rate"] &&
    args["output-rate"]
  ) {
    ratesMap[args.model] = {
      model: args.model,
      uncachedInputPerMillion: Number(args["uncached-rate"]),
      cacheReadPerMillion: Number(args["cached-rate"]),
      outputPerMillion: Number(args["output-rate"]),
      source: "CLI explicit list rate override",
    };
  }

  const mode = args.mode ?? "grade";
  if (mode === "aggregate") {
    const files: string[] = [];
    if (args.trials) {
      files.push(
        ...args.trials.split(",").map((s) => resolve(s.trim())).filter(Boolean),
      );
    }
    if (args["trials-dir"]) {
      for await (const e of Deno.readDir(args["trials-dir"])) {
        if (e.isFile && e.name.endsWith(".json") && e.name !== "summary.json") {
          files.push(join(resolve(args["trials-dir"]), e.name));
        }
      }
    }
    files.sort((a, b) => basename(a).localeCompare(basename(b)));
    const outDir = resolve(args["out-dir"] ?? "results/enterprise/ai-bench");
    const summary = await aggregateTrials({
      trialFiles: files,
      ratesMap,
      allowUnpriced: Boolean(args["allow-unpriced"]),
      outDir,
    });
    console.log(JSON.stringify(summary.summaries, null, 2));
    Deno.exit(0);
  }

  const task = args.task ?? "greenfield";
  const baseUrl = (args["base-url"] ?? "http://127.0.0.1:8080").replace(
    /\/+$/,
    "",
  );
  const readerToken = args["reader-token"] ?? "tok-reader";
  const writerToken = args["writer-token"] ?? "tok-writer";
  const writer2Token = args["writer2-token"] ?? "tok-writer-2";
  const adminToken = args["admin-token"] ?? "tok-admin";

  const baseSuitePath = resolve("extended/enterprise/conformance/suite.ts");
  let baseReport: Record<string, unknown> | null = null;
  if (!args["skip-base"] || task === "greenfield" || task === "warm-bugfix") {
    const suiteArgs = [
      "run",
      "-A",
      baseSuitePath,
      "--base-url",
      baseUrl,
      "--reader-token",
      readerToken,
      "--writer-token",
      writerToken,
      "--writer2-token",
      writer2Token,
      "--admin-token",
      adminToken,
    ];
    for (
      const opt of [
        "quota-max",
        "quota-window",
        "kill-replica-cmd",
        "restart-replica-cmd",
        "migrate-v2-cmd",
        "traces-file",
      ] as const
    ) {
      if (args[opt]) suiteArgs.push(`--${opt}`, args[opt]!);
    }
    const proc = await new Deno.Command("deno", {
      args: suiteArgs,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(proc.stdout);
    baseReport = stdout ? JSON.parse(stdout) : {
      allPassed: false,
      passedCount: 0,
      totalCount: 11,
      stderr: new TextDecoder().decode(proc.stderr),
    };
  }

  let changeRequestChecks: CheckResult[] = [];
  if (task === "warm-change-request") {
    changeRequestChecks = await runChangeRequestChecks({
      baseUrl,
      readerToken,
      writerToken,
      writer2Token,
      adminToken,
      migrateV3Cmd: args["migrate-v3-cmd"]
        ? args["migrate-v3-cmd"].split(" ").filter(Boolean)
        : undefined,
      cwd: args.cwd,
    });
  }

  const basePassed = (baseReport?.passedCount as number | undefined) ?? 0;
  const baseTotal = (baseReport?.totalCount as number | undefined) ?? 0;
  const crPassed = changeRequestChecks.filter((c) => c.passed).length;
  const crTotal = changeRequestChecks.length;
  const passedCount = basePassed + crPassed;
  const totalCount = baseTotal + crTotal;
  const report = {
    task,
    baseUrl,
    gradedAt: new Date().toISOString(),
    passedCount,
    totalCount,
    allPassed: passedCount === totalCount && totalCount > 0,
    baseConformance: baseReport,
    changeRequestChecks,
  };

  if (args.out) {
    await Deno.writeTextFile(args.out, JSON.stringify(report, null, 2) + "\n");
  }
  console.log(JSON.stringify(report, null, 2));
  Deno.exit(report.allPassed ? 0 : 1);
}
