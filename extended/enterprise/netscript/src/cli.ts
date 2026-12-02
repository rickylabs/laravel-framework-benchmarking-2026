/**
 * Unified single-binary CLI for NetScript Enterprise Chirper (`migrate`, `migrate-v2`,
 * `serve-chirps`, `serve-bff`).
 *
 * @module
 */

import { loadConfig } from './config.ts';
import { runMigrateV1, runMigrateV2 } from './db/migrate.ts';
import { startChirpsService } from './services/chirps-service.ts';
import { startFeedBffService } from './services/feed-bff.ts';

async function main(): Promise<void> {
  const cmd = Deno.args[0]?.trim() ?? 'serve-chirps';
  switch (cmd) {
    case 'migrate': {
      const cfg = loadConfig('migrate');
      await runMigrateV1(cfg.databaseUrl);
      return;
    }
    case 'migrate-v2': {
      const cfg = loadConfig('migrate-v2');
      await runMigrateV2(cfg.databaseUrl);
      return;
    }
    case 'serve-chirps': {
      const cfg = loadConfig('chirps-service');
      await startChirpsService(cfg);
      return;
    }
    case 'serve-bff': {
      const cfg = loadConfig('feed-bff');
      await startFeedBffService(cfg);
      return;
    }
    default: {
      console.error(`Unknown command '${cmd}'. Expected: migrate | migrate-v2 | serve-chirps | serve-bff`);
      Deno.exit(2);
    }
  }
}

if (import.meta.main) {
  await main();
}
