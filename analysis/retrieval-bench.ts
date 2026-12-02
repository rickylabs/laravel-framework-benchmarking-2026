#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-net --allow-env
/**
 * Targeted Knowledge Retrieval Benchmark:
 * Compares context payload bytes, estimated tokens (chars / 4), and tool round-trips
 * across 5 enterprise backend engineering tasks for:
 *   1. NetScript v0.0.10 (MCP deterministic retrieval + deno doc --filter + Skills)
 *   2. Laravel Rust 0.1.x (Static .agents/skills + raw Cargo crate Markdown docs)
 *   3. Encore.ts (llms.txt index + raw docs/ts/*.md pages)
 *
 * Read-only with respect to all app directories (`netscript-deno/`, `laravel-rust/`, etc.).
 */

import { resolve } from 'jsr:@std/path@^1';

interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id: number | string | null;
  readonly result?: {
    readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    readonly isError?: boolean;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

interface McpCall {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

interface TaskSpec {
  readonly id: string;
  readonly title: string;
  readonly netscript: {
    readonly mcpCalls: readonly McpCall[];
    readonly denoDocFilters: readonly { readonly pkg: string; readonly filter: string }[];
    readonly skillFiles: readonly string[];
  };
  readonly laravelRust: {
    readonly skillUrls: readonly string[];
    readonly docUrls: readonly string[];
    readonly docNames: readonly string[];
  };
  readonly encoreTs: {
    readonly docUrls: readonly string[];
    readonly docNames: readonly string[];
  };
}

const WORKSPACE_ROOT = resolve(new URL('..', import.meta.url).pathname);
const NETSCRIPT_APP_DIR = resolve(WORKSPACE_ROOT, 'netscript-deno');
const NETSCRIPT_DOCS_DIR = resolve(NETSCRIPT_APP_DIR, '.netscript/docs');
const OUTPUT_JSON = resolve(WORKSPACE_ROOT, 'analysis/retrieval-bench-results.json');

const TASKS: readonly TaskSpec[] = [
  {
    id: 't1-contract-rest-validation',
    title: 'Contract-First REST + OpenAPI + Typed Validation (422)',
    netscript: {
      mcpCalls: [
        {
          tool: 'find_guidance',
          args: {
            intent: 'contract-first oRPC REST endpoint Zod validation OpenAPI ServiceBuilder',
            limit: 4,
          },
        },
        { tool: 'search_exports', args: { query: 'validationFailed', limit: 5 } },
      ],
      denoDocFilters: [
        { pkg: 'jsr:@netscript/contracts@0.0.10', filter: 'baseContract' },
        { pkg: 'jsr:@netscript/contracts@0.0.10', filter: 'validationFailed' },
      ],
      skillFiles: ['.agents/skills/netscript-build/SKILL.md'],
    },
    laravelRust: {
      skillUrls: [
        'https://raw.githubusercontent.com/laravel/rust/0.x/.agents/skills/writing-laravel-rust-apps/SKILL.md',
        'https://raw.githubusercontent.com/laravel/rust/0.x/.agents/skills/validation-and-input/SKILL.md',
      ],
      docUrls: [
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/routing.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/validation.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/responses.md',
      ],
      docNames: ['docs/routing.md', 'docs/validation.md', 'docs/responses.md'],
    },
    encoreTs: {
      docUrls: [
        'https://encore.dev/docs/ts/primitives/defining-apis.md',
        'https://encore.dev/docs/ts/primitives/validation.md',
        'https://encore.dev/docs/ts/develop/api-docs.md',
      ],
      docNames: ['defining-apis.md', 'validation.md', 'api-docs.md'],
    },
  },
  {
    id: 't2-multidb-pooling-migrations',
    title: 'Multi-DB Persistence, Connection Pooling & Migrations (MySQL + PG)',
    netscript: {
      mcpCalls: [
        {
          tool: 'find_guidance',
          args: {
            intent: 'Prisma database adapter MySQL PostgreSQL poolSize migrations',
            limit: 4,
          },
        },
        { tool: 'list_commands', args: { filter: 'db', limit: 20 } },
      ],
      denoDocFilters: [
        { pkg: 'jsr:@netscript/database@0.0.10/adapters/mysql', filter: 'createMysqlAdapter' },
        { pkg: 'jsr:@netscript/database@0.0.10/adapters/postgres', filter: 'createPostgresAdapter' },
      ],
      skillFiles: [],
    },
    laravelRust: {
      skillUrls: [
        'https://raw.githubusercontent.com/laravel/rust/0.x/.agents/skills/database-and-models/SKILL.md',
      ],
      docUrls: [
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/database.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/migrations.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/queries.md',
      ],
      docNames: ['docs/database.md', 'docs/migrations.md', 'docs/queries.md'],
    },
    encoreTs: {
      docUrls: [
        'https://encore.dev/docs/ts/primitives/databases.md',
        'https://encore.dev/docs/ts/develop/orms.md',
        'https://encore.dev/docs/ts/develop/orms/prisma.md',
      ],
      docNames: ['databases.md', 'orms.md', 'orms/prisma.md'],
    },
  },
  {
    id: 't3-auth-and-rolling-quotas',
    title: 'Auth Pipeline + Per-Principal Rolling Rate Quotas (401/403/429)',
    netscript: {
      mcpCalls: [
        {
          tool: 'find_guidance',
          args: {
            intent: 'service auth authentication authorization rolling rate limit GCRA',
            limit: 4,
          },
        },
        { tool: 'search_exports', args: { query: 'ProcedureRateLimit', limit: 6 } },
      ],
      denoDocFilters: [
        { pkg: 'jsr:@netscript/service@0.0.10/rate-limit', filter: 'createMemoryRateLimitStore' },
        { pkg: 'jsr:@netscript/service@0.0.10', filter: 'ServiceBuilder' },
      ],
      skillFiles: [],
    },
    laravelRust: {
      skillUrls: [
        'https://raw.githubusercontent.com/laravel/rust/0.x/.agents/skills/auth-and-authorization/SKILL.md',
      ],
      docUrls: [
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/authentication.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/authorization.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/rate-limiting.md',
      ],
      docNames: ['docs/authentication.md', 'docs/authorization.md', 'docs/rate-limiting.md'],
    },
    encoreTs: {
      docUrls: [
        'https://encore.dev/docs/ts/develop/auth.md',
        'https://encore.dev/docs/ts/develop/middleware.md',
        'https://encore.dev/docs/ts/runtime/auth.md',
      ],
      docNames: ['auth.md', 'middleware.md', 'runtime/auth.md'],
    },
  },
  {
    id: 't4-durable-queues-dlq',
    title: 'Durable Typed Queues, Retries & Dead-Letter Storage',
    netscript: {
      mcpCalls: [
        {
          tool: 'find_guidance',
          args: {
            intent: 'durable typed queue createTypedQueue retries dead letter store',
            limit: 4,
          },
        },
        { tool: 'search_exports', args: { query: 'createTypedQueue', limit: 6 } },
      ],
      denoDocFilters: [
        { pkg: 'jsr:@netscript/queue@0.0.10', filter: 'createTypedQueue' },
      ],
      skillFiles: [],
    },
    laravelRust: {
      skillUrls: [
        'https://raw.githubusercontent.com/laravel/rust/0.x/.agents/skills/queues-and-workflows/SKILL.md',
      ],
      docUrls: [
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/queues.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/events.md',
      ],
      docNames: ['docs/queues.md', 'docs/events.md'],
    },
    encoreTs: {
      docUrls: [
        'https://encore.dev/docs/ts/primitives/pubsub.md',
        'https://encore.dev/docs/ts/runtime/pubsub.md',
      ],
      docNames: ['pubsub.md', 'runtime/pubsub.md'],
    },
  },
  {
    id: 't5-sse-inprocess-otel',
    title: 'Authorized SSE Stream Proxy + In-Process RPC + OpenTelemetry',
    netscript: {
      mcpCalls: [
        {
          tool: 'find_guidance',
          args: {
            intent: 'authorizing SSE stream proxy withStreamProxy in-process SDK transport traceparent',
            limit: 4,
          },
        },
        { tool: 'search_exports', args: { query: 'createInProcessTransport', limit: 6 } },
      ],
      denoDocFilters: [
        { pkg: 'jsr:@netscript/sdk@0.0.10/in-process', filter: 'createInProcessTransport' },
      ],
      skillFiles: ['.agents/skills/netscript-operate/SKILL.md'],
    },
    laravelRust: {
      skillUrls: [],
      docUrls: [
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/broadcasting.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/tracing.md',
        'https://raw.githubusercontent.com/laravel/rust-framework/main/docs/http-client.md',
      ],
      docNames: ['docs/broadcasting.md', 'docs/tracing.md', 'docs/http-client.md'],
    },
    encoreTs: {
      docUrls: [
        'https://encore.dev/docs/ts/primitives/streaming-apis.md',
        'https://encore.dev/docs/ts/primitives/api-calls.md',
        'https://encore.dev/docs/ts/observability/logging.md',
      ],
      docNames: ['streaming-apis.md', 'api-calls.md', 'observability/logging.md'],
    },
  },
];

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Execute one batch of NetScript MCP calls against a single stdio MCP server process. */
async function callNetScriptMcpBatch(
  calls: readonly McpCall[],
): Promise<{
  readonly responses: readonly {
    readonly tool: string;
    readonly contentText: string;
    readonly contentBytes: number;
    readonly rawRpcBytes: number;
    readonly isError: boolean;
  }[];
  readonly wallMs: number;
}> {
  const start = performance.now();
  const cmd = new Deno.Command(Deno.execPath(), {
    cwd: NETSCRIPT_APP_DIR,
    args: [
      'run',
      '--no-lock',
      '--minimum-dependency-age=0',
      '--config',
      `${NETSCRIPT_APP_DIR}/deno.json`,
      '-A',
      'jsr:@netscript/cli@0.0.10',
      'agent',
      'mcp',
      '--project-root',
      NETSCRIPT_APP_DIR,
      '--docs-root',
      NETSCRIPT_DOCS_DIR,
    ],
    stdin: 'piped',
    stdout: 'piped',
    stderr: 'piped',
  });

  const child = cmd.spawn();
  const writer = child.stdin.getWriter();

  const lines: string[] = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'retrieval-bench', version: '1.0.0' },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
  ];

  const idToTool = new Map<number, string>();
  let nextId = 2;
  for (const call of calls) {
    const id = nextId++;
    idToTool.set(id, call.tool);
    lines.push(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: call.tool, arguments: call.args },
    }));
  }

  await writer.write(encoder.encode(`${lines.join('\n')}\n`));
  await writer.close();

  const [stdoutText, stderrText, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.status,
  ]);
  const wallMs = Math.round(performance.now() - start);

  if (!status.success) {
    throw new Error(`MCP server failed (${status.code}): ${stderrText}`);
  }

  const results: {
    readonly tool: string;
    readonly contentText: string;
    readonly contentBytes: number;
    readonly rawRpcBytes: number;
    readonly isError: boolean;
  }[] = [];

  for (const line of stdoutText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as JsonRpcResponse;
    if (typeof parsed.id === 'number' && idToTool.has(parsed.id)) {
      const tool = idToTool.get(parsed.id)!;
      const contentText = parsed.result?.content?.map((c) => c.text ?? '').join('\n') ??
        JSON.stringify(parsed.error ?? {});
      results.push({
        tool,
        contentText,
        contentBytes: utf8Bytes(contentText),
        rawRpcBytes: utf8Bytes(trimmed),
        isError: Boolean(parsed.error || parsed.result?.isError),
      });
    }
  }

  return { responses: results, wallMs };
}

async function runDenoDoc(pkg: string, filter: string): Promise<{
  readonly text: string;
  readonly bytes: number;
  readonly wallMs: number;
}> {
  const start = performance.now();
  const cmd = new Deno.Command(Deno.execPath(), {
    cwd: NETSCRIPT_APP_DIR,
    args: ['doc', '--filter', filter, pkg],
    stdout: 'piped',
    stderr: 'piped',
  });
  const out = await cmd.output();
  const wallMs = Math.round(performance.now() - start);
  const text = new TextDecoder().decode(out.stdout);
  if (!out.success && text.trim().length === 0) {
    const err = new TextDecoder().decode(out.stderr);
    throw new Error(`deno doc failed for ${pkg} (${filter}): ${err}`);
  }
  return { text, bytes: utf8Bytes(text), wallMs };
}

async function fetchUrlSize(url: string): Promise<{ readonly bytes: number; readonly chars: number; readonly wallMs: number }> {
  const start = performance.now();
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'netscript-benchmark-retrieval/1.0' },
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const text = await resp.text();
  return {
    bytes: utf8Bytes(text),
    chars: text.length,
    wallMs: Math.round(performance.now() - start),
  };
}

async function main(): Promise<void> {
  console.log('Running Targeted Knowledge Retrieval Benchmark across 5 enterprise tasks...');

  // Measure full-corpus baselines first.
  const nsLlmsFull = await Deno.readTextFile(resolve(NETSCRIPT_DOCS_DIR, 'llms-full.txt'));
  const nsLlmsIndex = await Deno.readTextFile(resolve(NETSCRIPT_DOCS_DIR, 'llms.txt'));
  const encoreLlmsTxt = await fetchUrlSize('https://encore.dev/llms.txt');
  const encoreLlmsFull = await fetchUrlSize('https://encore.dev/llms-full.txt');

  // Batch all NetScript MCP tool calls in a single server session to measure true response payloads cleanly,
  // while also recording individual round-trip counts per task.
  const allMcpCalls: McpCall[] = [];
  const taskMcpSlices: { start: number; count: number }[] = [];
  for (const task of TASKS) {
    taskMcpSlices.push({ start: allMcpCalls.length, count: task.netscript.mcpCalls.length });
    allMcpCalls.push(...task.netscript.mcpCalls);
  }
  const mcpBatch = await callNetScriptMcpBatch(allMcpCalls);

  const taskResults = [];

  for (let i = 0; i < TASKS.length; i++) {
    const task = TASKS[i];
    const slice = taskMcpSlices[i];
    const mcpResponses = mcpBatch.responses.slice(slice.start, slice.start + slice.count);

    let nsContextBytes = 0;
    let nsRawRpcBytes = 0;
    let nsTokens = 0;
    const nsArtifacts: Record<string, unknown>[] = [];

    for (const r of mcpResponses) {
      nsContextBytes += r.contentBytes;
      nsRawRpcBytes += r.rawRpcBytes;
      nsTokens += estimateTokens(r.contentText);
      nsArtifacts.push({
        source: `mcp:${r.tool}`,
        contextBytes: r.contentBytes,
        rawRpcBytes: r.rawRpcBytes,
        estTokens: estimateTokens(r.contentText),
        isError: r.isError,
      });
    }

    for (const dd of task.netscript.denoDocFilters) {
      const res = await runDenoDoc(dd.pkg, dd.filter);
      nsContextBytes += res.bytes;
      nsRawRpcBytes += res.bytes;
      nsTokens += estimateTokens(res.text);
      nsArtifacts.push({
        source: `deno_doc:${dd.pkg}#${dd.filter}`,
        contextBytes: res.bytes,
        estTokens: estimateTokens(res.text),
        wallMs: res.wallMs,
      });
    }

    for (const skillRel of task.netscript.skillFiles) {
      const skillText = await Deno.readTextFile(resolve(NETSCRIPT_APP_DIR, skillRel));
      const b = utf8Bytes(skillText);
      nsContextBytes += b;
      nsRawRpcBytes += b;
      nsTokens += estimateTokens(skillText);
      nsArtifacts.push({
        source: `skill:${skillRel}`,
        contextBytes: b,
        estTokens: estimateTokens(skillText),
      });
    }

    const nsRoundTrips = task.netscript.mcpCalls.length + task.netscript.denoDocFilters.length +
      task.netscript.skillFiles.length;

    // Laravel Rust: Skills + docs-path resolution + full Markdown docs
    let lrBytes = 0;
    let lrChars = 0;
    const lrArtifacts: Record<string, unknown>[] = [];
    for (const u of task.laravelRust.skillUrls) {
      const r = await fetchUrlSize(u);
      lrBytes += r.bytes;
      lrChars += r.chars;
      lrArtifacts.push({ source: u.split('/').slice(-2).join('/'), bytes: r.bytes, estTokens: Math.ceil(r.chars / 4) });
    }
    for (let j = 0; j < task.laravelRust.docUrls.length; j++) {
      const r = await fetchUrlSize(task.laravelRust.docUrls[j]);
      lrBytes += r.bytes;
      lrChars += r.chars;
      lrArtifacts.push({ source: task.laravelRust.docNames[j], bytes: r.bytes, estTokens: Math.ceil(r.chars / 4) });
    }
    // +1 round trip if skills invoke docs-path.sh before reading docs
    const lrRoundTrips = task.laravelRust.skillUrls.length + (task.laravelRust.skillUrls.length > 0 ? 1 : 0) +
      task.laravelRust.docUrls.length;

    // Encore.ts: llms.txt discovery (amortized or per-lookup) + targeted .md pages
    let encBytes = 0;
    let encChars = 0;
    const encArtifacts: Record<string, unknown>[] = [];
    for (let j = 0; j < task.encoreTs.docUrls.length; j++) {
      const r = await fetchUrlSize(task.encoreTs.docUrls[j]);
      encBytes += r.bytes;
      encChars += r.chars;
      encArtifacts.push({ source: task.encoreTs.docNames[j], bytes: r.bytes, estTokens: Math.ceil(r.chars / 4) });
    }
    const encRoundTrips = 1 + task.encoreTs.docUrls.length; // 1 index lookup + N page fetches

    taskResults.push({
      id: task.id,
      title: task.title,
      netscript: {
        roundTrips: nsRoundTrips,
        contextBytes: nsContextBytes,
        rawRpcBytes: nsRawRpcBytes,
        estTokens: nsTokens,
        artifacts: nsArtifacts,
      },
      laravelRust: {
        roundTrips: lrRoundTrips,
        contextBytes: lrBytes,
        estTokens: Math.ceil(lrChars / 4),
        artifacts: lrArtifacts,
      },
      encoreTs: {
        roundTrips: encRoundTrips,
        indexDiscoveryBytesOnce: encoreLlmsTxt.bytes,
        contextBytesTargetedDocsOnly: encBytes,
        estTokensTargetedDocsOnly: Math.ceil(encChars / 4),
        contextBytesWithIndex: encBytes + encoreLlmsTxt.bytes,
        estTokensWithIndex: Math.ceil((encChars + encoreLlmsTxt.chars) / 4),
        artifacts: encArtifacts,
      },
    });
  }

  const totals = {
    netscript: {
      roundTrips: taskResults.reduce((a, t) => a + t.netscript.roundTrips, 0),
      contextBytes: taskResults.reduce((a, t) => a + t.netscript.contextBytes, 0),
      rawRpcBytes: taskResults.reduce((a, t) => a + t.netscript.rawRpcBytes, 0),
      estTokens: taskResults.reduce((a, t) => a + t.netscript.estTokens, 0),
    },
    laravelRust: {
      roundTrips: taskResults.reduce((a, t) => a + t.laravelRust.roundTrips, 0),
      contextBytes: taskResults.reduce((a, t) => a + t.laravelRust.contextBytes, 0),
      estTokens: taskResults.reduce((a, t) => a + t.laravelRust.estTokens, 0),
    },
    encoreTs: {
      roundTrips: taskResults.reduce((a, t) => a + t.encoreTs.roundTrips, 0),
      contextBytesTargetedDocsOnly: taskResults.reduce(
        (a, t) => a + t.encoreTs.contextBytesTargetedDocsOnly,
        0,
      ),
      estTokensTargetedDocsOnly: taskResults.reduce(
        (a, t) => a + t.encoreTs.estTokensTargetedDocsOnly,
        0,
      ),
      contextBytesWithOnceIndex: taskResults.reduce(
        (a, t) => a + t.encoreTs.contextBytesTargetedDocsOnly,
        0,
      ) + encoreLlmsTxt.bytes,
      estTokensWithOnceIndex: taskResults.reduce(
        (a, t) => a + t.encoreTs.estTokensTargetedDocsOnly,
        0,
      ) + Math.ceil(encoreLlmsTxt.chars / 4),
    },
  };

  const report = {
    generatedAt: new Date().toISOString(),
    tokenEstimator: 'Math.ceil(chars / 4)',
    baselines: {
      netscriptLlmsTxtBytes: utf8Bytes(nsLlmsIndex),
      netscriptLlmsTxtTokens: estimateTokens(nsLlmsIndex),
      netscriptLlmsFullBytes: utf8Bytes(nsLlmsFull),
      netscriptLlmsFullTokens: estimateTokens(nsLlmsFull),
      encoreLlmsTxtBytes: encoreLlmsTxt.bytes,
      encoreLlmsTxtTokens: Math.ceil(encoreLlmsTxt.chars / 4),
      encoreLlmsFullBytes: encoreLlmsFull.bytes,
      encoreLlmsFullTokens: Math.ceil(encoreLlmsFull.chars / 4),
    },
    mcpBatchWallMs: mcpBatch.wallMs,
    tasks: taskResults,
    totals,
  };

  await Deno.writeTextFile(OUTPUT_JSON, JSON.stringify(report, null, 2));
  console.log(`Saved ${OUTPUT_JSON}`);
  console.log(JSON.stringify({ baselines: report.baselines, totals: report.totals }, null, 2));
}

if (import.meta.main) {
  await main();
}
