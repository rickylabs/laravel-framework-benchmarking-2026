import { createBenchHandler } from './shared-handler.mjs';
import { validateEchoZod } from './zod-validator.mjs';

const port = Number(Deno.env.get('PORT') ?? '8000');
const label = Deno.env.get('RUNTIME_LABEL') ?? 'deno-native';
const handler = await createBenchHandler({ runtimeLabel: label, zodValidate: validateEchoZod });

Deno.serve({ port, hostname: '0.0.0.0', onListen: () => {} }, handler);
console.log(JSON.stringify({ ready: true, runtime: label, port }));
