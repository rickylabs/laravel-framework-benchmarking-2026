import { loadEnterpriseConfig } from './contracts.ts';
import { ensureEnterpriseSchemaAndSeed, startBatchedOutboxWorker } from './db.ts';
import { startWorkerServer } from './worker-entry.ts';

const cfg = loadEnterpriseConfig();

if (cfg.serviceRole === 'chirps' && Deno.env.get('SKIP_MIGRATE') !== '1') {
  await ensureEnterpriseSchemaAndSeed(cfg.databaseUrl);
}

const outbox = cfg.serviceRole === 'chirps' && Deno.env.get('ENABLE_OUTBOX') !== '0'
  ? startBatchedOutboxWorker(cfg.databaseUrl, `${cfg.serviceName}-${crypto.randomUUID().slice(0, 8)}`)
  : null;

let stopMain: (() => Promise<void>) | null = null;
const workers: Worker[] = [];

if (cfg.clusterWorkers <= 1) {
  stopMain = await startWorkerServer(false);
} else {
  const readyPromises: Promise<void>[] = [];
  for (let i = 0; i < cfg.clusterWorkers; i++) {
    const w = new Worker(new URL('./worker-entry.ts', import.meta.url).href, { type: 'module' });
    workers.push(w);
    readyPromises.push(
      new Promise<void>((resolve, reject) => {
        w.onmessage = (ev: MessageEvent<{ ready?: boolean }>) => {
          if (ev.data?.ready) resolve();
        };
        w.onerror = (ev) => reject(new Error(ev.message || 'Worker failed'));
      }),
    );
  }
  await Promise.all(readyPromises);
}

console.log(
  JSON.stringify({
    ready: true,
    service: cfg.serviceName,
    role: cfg.serviceRole,
    clusterWorkers: cfg.clusterWorkers,
    port: cfg.port,
  }),
);

const shutdown = async () => {
  for (const w of workers) w.terminate();
  if (stopMain) await stopMain();
  if (outbox) await outbox.stop();
  Deno.exit(0);
};
Deno.addSignalListener('SIGTERM', shutdown);
Deno.addSignalListener('SIGINT', shutdown);

if (cfg.clusterWorkers > 1) {
  await new Promise(() => {});
}
