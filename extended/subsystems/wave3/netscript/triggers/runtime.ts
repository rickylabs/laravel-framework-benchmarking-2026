/** Triggers background child health and runtime glue. @module */
import { closeKv } from '@netscript/kv';
import '@netscript/kv/redis';
import { runChildHealthProcess } from '@netscript/plugin/health';
import { startCombinedProcess, TriggerHealthMonitor } from '@netscript/plugin-triggers/runtime';

async function disposeHostResources(): Promise<void> {
  const specifier = Deno.env.get('NETSCRIPT_PLUGIN_SERVICE_BOOTSTRAP_MODULE');
  if (!specifier) return;
  const bootstrap: unknown = await import(specifier);
  if (typeof bootstrap !== 'object' || bootstrap === null) return;
  const dispose: unknown = Reflect.get(bootstrap, 'disposePluginServiceContext');
  if (typeof dispose === 'function') await dispose();
}

if (import.meta.main) {
  const health = new TriggerHealthMonitor();
  await runChildHealthProcess(
    async (_health, signal) => {
      await startCombinedProcess({ health, signal });
    },
    () => health.snapshot(),
    {
      health,
      hostname: Deno.env.get('NETSCRIPT_CHILD_HEALTH_HOSTNAME'),
      restartHistoryPath: '.data/child-health/triggers.json',
      onShutdown: [closeKv, disposeHostResources],
    },
  );
}
