# Wave2Chirper

A NetScript application scaffolded with `netscript init`.

## Quick Start

```bash
# Materialize npm dependencies and verify the project-local copy
deno install
deno task deps:verify
# Start the Fresh app directly (no Aspire orchestration)
deno task --cwd apps/netscript-web dev
```

## Project Structure

```
wave2-chirper/
├── apps/netscript-web/   # Fresh frontend (defineFreshApp)
├── contracts/        # Shared oRPC contracts (versioned)
├── plugins/          # Plugin registry and implementations
├── deno.json         # Workspace root configuration
├── package.json      # Deno runtime pin for npm materialization stability
└── netscript.config.ts  # NetScript framework configuration
```

## Commands

Use `packages/cli/bin/netscript-dev.ts` for local contributor workflows;
`packages/cli/bin/netscript.ts` mirrors the published public CLI surface.

| Command                                                | Description                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| `deno task deps:verify`                                | Verify project-local npm materialization against Deno's shared cache |
| `deno task --cwd apps/netscript-web dev`               | Start the Fresh app (Vite dev server)                                |
| `deno task check`                                      | Type-check all workspace members                                     |
| `deno task lint`                                       | Run linter                                                           |
| `deno task fmt`                                        | Format code                                                          |
| `deno task test`                                       | Run tests                                                            |
| `deno run -A packages/cli/bin/netscript-dev.ts --help` | Show local contributor CLI commands                                  |
| `deno run -A packages/cli/bin/netscript.ts --help`     | Show public CLI commands                                             |

## Windows dependency recovery

The scaffold pins Deno 2.9.8 because an upstream Windows defect can leave
`node_modules/.deno` incomplete even when the shared npm cache is intact. The
generated `deps:verify` preflight stops before Vite and reports every missing
file.

If verification fails, rebuild only this project's materialization:

```powershell
Remove-Item -Recurse -Force node_modules
deno install
deno task deps:verify
```

If the failure recurs, use Deno 2.9.8 and follow
[deno/deno#35804](https://github.com/denoland/deno/issues/35804).

## Database

Primary database: **PostgreSQL**. Self-provision the database and expose its
connection string with `POSTGRES_URI` or `DATABASE_URL`.

Use the local contributor CLI for database commands in this workspace:

```bash
deno run -A packages/cli/bin/netscript-dev.ts db init --name init
deno run -A packages/cli/bin/netscript-dev.ts db generate
deno run -A packages/cli/bin/netscript-dev.ts db seed
deno run -A packages/cli/bin/netscript-dev.ts db status
```

## Learn More

- [NetScript Documentation](https://github.com/rickylabs/netscript)
- [Deno Manual](https://docs.deno.com)
- [Fresh](https://fresh.deno.dev)
- [oRPC](https://orpc.unnoq.com)
