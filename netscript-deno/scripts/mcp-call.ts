/**
 * Lightweight stdio JSON-RPC client for invoking the NetScript MCP server.
 *
 * Usage:
 *   deno run -A scripts/mcp-call.ts tools/list
 *   deno run -A scripts/mcp-call.ts call list_commands '{}'
 *   deno run -A scripts/mcp-call.ts call find_guidance '{"task":"..."}'
 *   deno run -A scripts/mcp-call.ts batch requests.json
 */

interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id: number | string | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

interface BatchCall {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const PROJECT_ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const DOCS_ROOT = `${PROJECT_ROOT}/.netscript/docs`;

/** Start the NetScript MCP server and run a sequence of JSON-RPC requests. */
async function invokeMcp(requests: readonly BatchCall[]): Promise<JsonRpcResponse[]> {
  const command = new Deno.Command(Deno.execPath(), {
    cwd: PROJECT_ROOT,
    args: [
      'run',
      '--no-lock',
      '--minimum-dependency-age=0',
      '--config',
      `${PROJECT_ROOT}/deno.json`,
      '-A',
      'jsr:@netscript/cli@0.0.11-canary.2',
      'agent',
      'mcp',
      '--project-root',
      PROJECT_ROOT,
      '--docs-root',
      DOCS_ROOT,
    ],
    stdin: 'piped',
    stdout: 'piped',
    stderr: 'piped',
  });

  const child = command.spawn();
  const writer = child.stdin.getWriter();
  const encoder = new TextEncoder();

  const payloadLines: string[] = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'netscript-bench-mcp-client', version: '1.0.0' },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }),
  ];

  let nextId = 2;
  const expectedIds = new Set<number>([1]);
  for (const req of requests) {
    const id = nextId++;
    expectedIds.add(id);
    payloadLines.push(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: req.method,
      params: req.params ?? {},
    }));
  }

  await writer.write(encoder.encode(`${payloadLines.join('\n')}\n`));
  await writer.close();

  const stdoutPromise = new Response(child.stdout).text();
  const stderrPromise = new Response(child.stderr).text();
  const status = await child.status;
  const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);

  if (!status.success) {
    throw new Error(`MCP server exited with ${status.code}: ${stderr}`);
  }

  const responses: JsonRpcResponse[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as JsonRpcResponse;
    if (typeof parsed.id === 'number' && parsed.id > 1 && expectedIds.has(parsed.id)) {
      responses.push(parsed);
    }
  }
  return responses;
}

if (import.meta.main) {
  const [subcommand, arg1, arg2] = Deno.args;
  let calls: BatchCall[];

  if (subcommand === 'tools/list') {
    calls = [{ method: 'tools/list', params: {} }];
  } else if (subcommand === 'call' && arg1) {
    const args = arg2 ? JSON.parse(arg2) as Record<string, unknown> : {};
    calls = [{ method: 'tools/call', params: { name: arg1, arguments: args } }];
  } else if (subcommand === 'batch' && arg1) {
    const raw = await Deno.readTextFile(arg1);
    calls = JSON.parse(raw) as BatchCall[];
  } else {
    console.error('Usage: mcp-call.ts <tools/list | call <tool> [json] | batch <file.json>>');
    Deno.exit(2);
  }

  const results = await invokeMcp(calls);
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
}
