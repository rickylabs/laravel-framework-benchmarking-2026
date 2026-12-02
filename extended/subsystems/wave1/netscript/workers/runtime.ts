/** Workers background child health and runtime glue.
 * startCombinedProcess resolves and registers the generated job registry once.
 * Do not re-resolve its path here: a second resolver can hide compiled jobs at dispatch.
 * @module
 */
import { closeKv } from '@netscript/kv';
import { type ChildHealthSnapshot, runChildHealthProcess } from '@netscript/plugin/health';
import { startCombinedProcess } from '@netscript/plugin-workers/runtime';

async function disposeHostResources(): Promise<void> {
  const specifier = Deno.env.get('NETSCRIPT_PLUGIN_SERVICE_BOOTSTRAP_MODULE');
  if (!specifier) return;
  const bootstrap: unknown = await import(specifier);
  if (typeof bootstrap !== 'object' || bootstrap === null) return;
  const dispose: unknown = Reflect.get(bootstrap, 'disposePluginServiceContext');
  if (typeof dispose === 'function') await dispose();
}

if (import.meta.main) {
  let snapshot: (() => ChildHealthSnapshot | Promise<ChildHealthSnapshot>) | undefined;
  await runChildHealthProcess(
    async (health, signal) => {
      await startCombinedProcess({
        health,
        signal,
        seedHandoff: new URL('../.netscript/sample-seed.json', import.meta.url),
        onStarted: (readHealth) => {
          snapshot = readHealth;
        },
      });
    },
    () => snapshot?.(),
    {
      hostname: Deno.env.get('NETSCRIPT_CHILD_HEALTH_HOSTNAME'),
      onShutdown: [closeKv, disposeHostResources],
    },
  );
}
