/**
 * Unified `chirper` CLI dispatcher for standalone compiled binaries (`migrate` | `serve`).
 *
 * Designed so standalone binaries can run `chirper migrate` and `chirper serve`
 * inside minimal `debian:bookworm-slim` containers without Deno CLI or Prisma CLI.
 *
 * @module
 */

import { runStandaloneMigrateAndSeed } from '../../../database/shared/chirper-ddl.ts';
import type {
  ChirperDatabaseHandle,
  ChirperDbProvider,
} from '../../../database/shared/types.ts';
import { startChirperServer } from './server.ts';

function printUsage(provider: ChirperDbProvider): void {
  console.log(
    `chirper (${provider}) — NetScript v0.0.11-canary.2 compiled Chirper binary\n\nUsage:\n  chirper migrate   Apply DDL migration if needed and idempotently seed 10 authors / 200 chirps\n  chirper serve     Start the Chirper HTTP/oRPC server on PORT (default 8000)\n`,
  );
}

/** Execute `chirper` CLI command for a single provider database handle. */
export async function runChirperCli(
  getHandle: () => Promise<ChirperDatabaseHandle>,
  provider: ChirperDbProvider,
  args: readonly string[] = Deno.args,
): Promise<void> {
  const cmd = (args[0] ?? 'serve').trim();

  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage(provider);
    return;
  }

  if (cmd === 'migrate') {
    await runStandaloneMigrateAndSeed(getHandle, provider);
    Deno.exit(0);
  }

  if (cmd === 'serve') {
    const handle = await getHandle();
    await startChirperServer(handle);
    return;
  }

  console.error(`Unknown chirper command '${cmd}'. Expected 'migrate' or 'serve'.`);
  Deno.exit(2);
}
