import LeafMod from '/app/fly-leaf/leaf.full.mjs';
await new Promise((r) => setTimeout(r, 0));
const Leaf = LeafMod.default ?? LeafMod;
if (!globalThis.Deno) globalThis.Deno = Leaf;

import { createBenchHandler } from './shared-handler.mjs';
import { validateEchoZod } from './zod-validator.mjs';

const port = Number(Deno.env.get('PORT') ?? '8000');
const label = Deno.env.get('RUNTIME_LABEL') ?? 'bun-flyleaf';
const handler = await createBenchHandler({ runtimeLabel: label, zodValidate: validateEchoZod });

Bun.serve({ port, hostname: '0.0.0.0', fetch: handler });
console.log(JSON.stringify({ ready: true, runtime: label, port }));
