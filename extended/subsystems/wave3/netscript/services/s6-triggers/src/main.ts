import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';
import { createS6DistributedCron } from './cron.ts';
import { createS6WatcherSubsystem } from './watcher.ts';
import { createS6WebhookProcessor } from './webhook.ts';
import { createMemoryS6TriggersRepository } from './adapters/memory-s-6-triggers-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';

function resolveLogLevel(): 'debug' | 'info' | 'warning' | 'error' {
  const raw = (Deno.env.get('LOG_LEVEL') ??
    (Deno.env.get('APP_ENV') === 'production' ? 'warning' : 'info')).toLowerCase();
  if (raw === 'warn') return 'warning';
  if (raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error') {
    return raw;
  }
  return 'warning';
}

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: 'text' });

  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
  const webhookSecret = Deno.env.get('WEBHOOK_SECRET') || 'wave3-webhook-secret';
  const watchDir = Deno.env.get('WATCH_DIR') || '/tmp/wave3-watch';
  const intervalMs = Math.max(
    50,
    Number.parseInt(Deno.env.get('CRON_INTERVAL_MS') ?? '500', 10) || 500,
  );
  const replicaId = Deno.env.get('REPLICA_ID') || 'replica-1';
  const redisUrl = Deno.env.get('REDIS_URL');
  const databaseUrl = Deno.env.get('DATABASE_URL');

  const webhook = createS6WebhookProcessor(webhookSecret);
  const watcher = await createS6WatcherSubsystem(watchDir);
  const cron = await createS6DistributedCron({
    replicaId,
    intervalMs,
    redisUrl,
    databaseUrl,
  });

  const baseRouter = createRouter(
    createMemoryS6TriggersRepository(),
    createRecordActivityPublisher(),
  );

  const app = createService(baseRouter, { name: 's6-triggers', version: '1.0.0' })
    .withHealth()
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('post', '/webhooks/ingest', async (c) => {
      const outcome = await webhook.handleIngest(c.req.raw);
      return c.json(outcome.body, outcome.status);
    })
    .route('post', '/watchers/burst', async (c) => {
      let body: Record<string, unknown> = {};
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        // Defaults apply when body is empty.
      }
      const files = typeof body.files === 'number' && body.files > 0 ? Math.floor(body.files) : 50;
      const mutations = typeof body.mutations === 'number' && body.mutations > 0
        ? Math.floor(body.mutations)
        : 1000;
      const result = await watcher.triggerBurst(files, mutations);
      return c.json(result, 200);
    })
    .route('get', '/watchers/stats', (c) => c.json(watcher.stats(), 200))
    .route('get', '/cron/stats', async (c) => c.json(await cron.stats(), 200))
    .onShutdown(async () => {
      await cron.close();
      await watcher.close();
    });

  await app.serve({ port, hostname: '0.0.0.0' });
}
