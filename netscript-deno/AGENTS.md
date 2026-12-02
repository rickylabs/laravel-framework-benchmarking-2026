<!-- netscript-agent:start -->
## NetScript build and tooling map

### Build in the framework's order

Use the architectural spine: database-derived schemas → contract → service → typed SDK and query factories → `definePage` composition → islands. The app build guide at `apps/<app>/AGENTS.md` explains the local examples and the project's `definePage`, `withResource`, and `withForm` composition conventions; read it before app work instead of inventing a parallel pattern, and use MCP `find_guidance` or the installed offline docs for `defineRouteContract`, `staleTime`, dehydration, and optimistic UI.

Use the CLI for mutations: `netscript contract`, `netscript service`, `netscript db`, and `netscript generate`. Create UI through `netscript ui:add page <path> --island`, `netscript ui:add island <Name> --query`, or `netscript ui:add data-table` rather than hand-building generated seams.

### Inspect Deno before implementing

The canonical primer is <https://deno.com/agents.md>. Its setup prompt is: "Read https://deno.com/agents.md and set up Deno in this project."

Use `deno doc <module>` or `deno doc --filter <symbol> <module>` to learn a package's public API, `deno info` to inspect the resolved graph, and `deno eval` for a quick behavioural probe. These come before reading package source over HTTP. For dependency work, use `deno outdated`, `deno why`, and `deno add` instead of hand-editing imports.

Run the workspace quality verbs it defines: `deno task check`, `deno task test`, `deno task lint`, and `deno task fmt:check`. A run is not finished until `deno task test` has run. For the deeper command map, call the `deno` skill; this file only points to it.

### MCP is the default surface

MCP is the default surface for NetScript work, not one option among several: NetScript is newer than your training data, so without the `netscript` MCP tools you will reimplement contracts, services, SDK clients, and UI seams the CLI already generates. Before implementing an unfamiliar NetScript API or architecture, call MCP `find_guidance` with the task. Use `search_docs` for literal lookup and `get_doc` for faithful retrieval. Check its `mode`; for complete text use `full: true` and follow `nextCursor` with `cursor` until absent. Use MCP `doctor` for NetScript, Aspire, project-wiring, and plugin prerequisites; use `get_app_status`, `get_recent_errors`, and the `analyze_*` tools for bounded runtime evidence. Offline framework and exact-version API docs are installed; start at `.netscript/docs/llms.txt`.

If no `netscript` MCP tools are listed, stop and recover before writing framework code:

1. If the `netscript` MCP server is up, call MCP `doctor`. If it is not, run `netscript plugin doctor` from the shell; there is no bare `netscript doctor`.
2. Re-run `netscript agent init --host <host>` for your agent host (`claude`, `vscode`, or `opencode`), then restart the host so it reloads its MCP configuration.

Before hand-rolled curl probes or print debugging, run `netscript plugin doctor`, `aspire doctor --format Json`, `aspire logs`, and `aspire otel logs`, `aspire otel spans`, or `aspire otel traces`. Drift is evidence-gated: `netscript agent drift record` and MCP `record_drift` require a recent successful diagnostic receipt. Receipts live under `.netscript/agent/diagnostics/`; accepted entries append to `.netscript/agent/drift.jsonl`.

### Invoke the right installed skill

Skills are addressed by their registered name. Call the skill by name and its body, with its bundled references, loads on demand. Hosts that register these names use their skill tool. On Claude Code, call the `repo-skills` bridge with the requested skill name; the bridge permits loading its canonical file and bundled references.

- Call the `netscript` skill to route an unfamiliar NetScript task.
- Call the `netscript-build` skill before scaffolding, adding, or generating contracts, services, database assets, plugins, or UI.
- Call the `netscript-design` skill for theme choice, visual design, compatible on-theme UI, and design self-audits.
- Call the `netscript-operate` skill for health, failures, recent runs, documentation lookup, and performance evidence.
- Call the `aspire` skill for AppHost lifecycle, resources, dashboards, logs, spans, and traces.
- Call the `deno` skill for Deno runtime, types, permissions, dependencies, or module resolution.
- If something hangs, vanishes, stays silent, or is Healthy but does not respond, start at the `.agents/skills/help.md` playbook.
<!-- netscript-agent:end -->
