# NetscriptDeno

A NetScript application scaffolded with `netscript init`.

## Quick Start

```bash
# Materialize npm dependencies and verify the project-local copy
deno install
deno task deps:verify
# Restore Aspire SDK modules (once), then start orchestration
# (run from the aspire/ subfolder so `aspire` sees apphost.mts + aspire.config.json)
cd aspire && aspire restore
cd ..
deno task aspire:start
```

The generated `aspire:start` task gives the first cold AppHost start 300 seconds by default. Aspire
reads `ASPIRE_CLI_START_TIMEOUT`; invoke `aspire start` directly with that environment variable for
a custom positive value. Use `deno task aspire:start:isolated` for isolated TypeScript AppHost
sessions so NetScript can apply session lifetime to configured-persistent containers.

## Project Structure

```
netscript-deno/
├── apps/netscript-deno-web/   # Fresh frontend (defineFreshApp)
├── contracts/        # Shared oRPC contracts (versioned)
├── plugins/          # Plugin registry and implementations
├── aspire/           # Aspire TypeScript orchestration (native Deno runtime)
│   ├── apphost.mts   # Entry point for `aspire start`
│   ├── .helpers/     # Generated register-*.mts helpers
│   ├── .aspire/      # Aspire SDK modules (aspire restore output)
│   └── deno.json     # AppHost import map (native Deno workspace member)
├── appsettings.json  # NetScript infrastructure config (Services/Databases/…)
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
| `deno task --cwd apps/netscript-deno-web dev`          | Start the Fresh app (Vite dev server)                                |
| `cd aspire && aspire restore`                          | Restore Aspire SDK modules (run once)                                |
| `deno task aspire:start`                               | Start Aspire orchestration with the configurable cold-start budget   |
| `deno task aspire:otel -- traces <resource>`           | Query detached AppHost telemetry with automatic dashboard fallback   |
| `deno task aspire:export -- -o telemetry.zip`          | Export detached AppHost telemetry with automatic dashboard fallback  |
| `deno task check`                                      | Type-check all workspace members                                     |
| `deno task lint`                                       | Run linter                                                           |
| `deno task fmt`                                        | Format code                                                          |
| `deno task test`                                       | Run tests                                                            |
| `deno run -A packages/cli/bin/netscript-dev.ts --help` | Show local contributor CLI commands                                  |
| `deno run -A packages/cli/bin/netscript.ts --help`     | Show public CLI commands                                             |

## Windows dependency recovery

The scaffold pins Deno 2.9.8 because an upstream Windows defect can leave `node_modules/.deno`
incomplete even when the shared npm cache is intact. The generated `deps:verify` preflight stops
before Vite and reports every missing file.

If verification fails, rebuild only this project's materialization:

```powershell
Remove-Item -Recurse -Force node_modules
deno install
deno task deps:verify
```

If the failure recurs, use Deno 2.9.8 and follow
[deno/deno#35804](https://github.com/denoland/deno/issues/35804).

### Detached Aspire telemetry

After generating traffic, use `deno task aspire:otel -- traces <resource>` or
`deno task aspire:export -- -o telemetry.zip`. These tasks first use Aspire automatic discovery,
then resolve this workspace’s dashboard URL from `aspire ps --format Json` and retry explicitly if
automatic discovery fails.

## Deployment CI

The scaffold includes GitHub Actions starter workflows under `.github/workflows`:

| Workflow                  | Purpose                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `deploy-compose-ghcr.yml` | Build and push Compose-backed container images to GHCR, then run `netscript deploy docker up` with `--clear-cache`. |
| `deploy-deno-deploy.yml`  | Run checks and promote a Deno Deploy target with `netscript deploy deno-deploy up`.                                 |
| `deploy-bare-metal.yml`   | Compile bare-metal service artifacts with `netscript deploy build` and upload them as workflow artifacts.           |

Use each workflow environment input as the promotion path: `development` first, then `staging`, then
`production` after the same artifact and configuration have passed review. The Compose/GHCR workflow
intentionally passes `--clear-cache` and does not persist `~/.aspire/deployments`, so Aspire
deployment state that may include prompted secrets is not saved in CI caches.

## Database

Primary database: **MySQL** (key `mysql` in `appsettings.json`). The Aspire orchestration layer
provisions it on `aspire start` — no manual container setup required.

Use the local contributor CLI for database commands in this workspace: Run these after the Aspire
AppHost has restored and started.

```bash
deno run -A packages/cli/bin/netscript-dev.ts db init --name init
deno run -A packages/cli/bin/netscript-dev.ts db generate
deno run -A packages/cli/bin/netscript-dev.ts db seed
deno run -A packages/cli/bin/netscript-dev.ts db status
```

The container is persistent by default. Update `Persistent: false` in `appsettings.json` if you
prefer an ephemeral instance during development.

## Learn More

- [NetScript Documentation](https://github.com/rickylabs/netscript)
- [Deno Manual](https://docs.deno.com)
- [Fresh](https://fresh.deno.dev)
- [oRPC](https://orpc.unnoq.com)
