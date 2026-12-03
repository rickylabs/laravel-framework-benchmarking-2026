import LeafMod from '/app/fly-leaf/leaf.full.mjs';
await new Promise((r) => setTimeout(r, 0));
const Leaf = LeafMod.default ?? LeafMod;
if (!globalThis.Deno) globalThis.Deno = Leaf;

import { Hono } from 'hono';
import { createBenchHandler } from './shared-handler.mjs';
import { validateEchoZod } from './zod-validator.mjs';

const port = Number(Deno.env.get('PORT') ?? '8000');
const label = 'ant-flyleaf';
const innerHandler = await createBenchHandler({ runtimeLabel: label, zodValidate: validateEchoZod });

const app = new Hono();
app.all('*', (c) => innerHandler(c.req.raw));

Ant.serve({ port, hostname: '0.0.0.0', fetch: app.fetch });
console.log(JSON.stringify({ ready: true, runtime: label, antVersion: Ant.version, port }));
