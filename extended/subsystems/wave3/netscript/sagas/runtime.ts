/** Sagas background child health and runtime glue. @module */
import { closeKv } from '@netscript/kv';
import '@netscript/kv/redis';
import { runChildHealthProcess } from '@netscript/plugin/health';
import { type SagaRuntimeSupervisor, startSagaRunner } from '@netscript/plugin-sagas/runtime';

async function disposeHostResources(): Promise<void> {
  const specifier = Deno.env.get('NETSCRIPT_PLUGIN_SERVICE_BOOTSTRAP_MODULE');
  if (!specifier) return;
  const bootstrap: unknown = await import(specifier);
  if (typeof bootstrap !== 'object' || bootstrap === null) return;
  const dispose: unknown = Reflect.get(bootstrap, 'disposePluginServiceContext');
  if (typeof dispose === 'function') await dispose();
}

if (import.meta.main) {
  let supervisor: SagaRuntimeSupervisor | undefined;
  await runChildHealthProcess(
    async (health, signal) => {
      supervisor = await startSagaRunner({ supervisor: { health } });
      try {
        await Promise.race([
          supervisor.waitForDelivery(),
          new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          }),
        ]);
      } finally {
        await supervisor.stop('background-child-shutdown');
      }
    },
    () => supervisor?.snapshot().childHealth,
    {
      hostname: Deno.env.get('NETSCRIPT_CHILD_HEALTH_HOSTNAME'),
      restartHistoryPath: '.data/child-health/sagas.json',
      onShutdown: [closeKv, disposeHostResources],
    },
  );
}
