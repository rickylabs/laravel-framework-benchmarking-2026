import { Hono as Hono422 } from 'hono-422';
import { Hono as Hono5Rc } from 'hono-5rc';
import { addRoute, createRouter, findRoute } from 'rou3';
import { configureLogging } from '@netscript/logger';
import { baseContract } from '@netscript/contracts';
import { createService } from '@netscript/service';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { CORSPlugin } from '@orpc/server/plugins';
import { implement, os } from '@orpc/server';
import { experimental_ZodSmartCoercionPlugin as ZodCoercion } from '@orpc/zod/zod4';
import Type from 'typebox';
import { Compile } from 'typebox/compile';
import { Type as SType } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { z } from 'zod';

await configureLogging({ level: 'warning', format: 'text' });

const EchoAuthorSchema = z.object({
  id: z.number().int().min(1),
  username: z.string().min(1),
  verified: z.boolean(),
});

const EchoItemSchema = z.object({
  id: z.number().int().min(1),
  text: z.string().min(1).max(1000),
  tags: z.array(z.string()),
  metrics: z.object({
    likes: z.number().int().min(0),
    reposts: z.number().int().min(0),
  }),
  nested: z.object({
    region: z.enum(['us', 'eu', 'apac']),
    flags: z.array(z.boolean()),
  }),
});

export const EchoValidateInputSchema = z.object({
  requestId: z.string().min(1),
  author: EchoAuthorSchema,
  items: z.array(EchoItemSchema).min(1).max(5000),
});

export const EchoValidateOutputSchema = z.object({
  ok: z.literal(true),
  count: z.number().int().min(1),
  checksum: z.number().int().nonnegative(),
  data: EchoValidateInputSchema,
});

export type EchoValidateInput = z.infer<typeof EchoValidateInputSchema>;
export type EchoValidateOutput = z.infer<typeof EchoValidateOutputSchema>;

const EchoTypeBox1 = Type.Object({
  requestId: Type.String({ minLength: 1 }),
  author: Type.Object({
    id: Type.Integer({ minimum: 1 }),
    username: Type.String({ minLength: 1 }),
    verified: Type.Boolean(),
  }),
  items: Type.Array(
    Type.Object({
      id: Type.Integer({ minimum: 1 }),
      text: Type.String({ minLength: 1, maxLength: 1000 }),
      tags: Type.Array(Type.String()),
      metrics: Type.Object({
        likes: Type.Integer({ minimum: 0 }),
        reposts: Type.Integer({ minimum: 0 }),
      }),
      nested: Type.Object({
        region: Type.Union([Type.Literal('us'), Type.Literal('eu'), Type.Literal('apac')]),
        flags: Type.Array(Type.Boolean()),
      }),
    }),
    { minItems: 1, maxItems: 5000 },
  ),
});
const checkTB1 = Compile(EchoTypeBox1);

const EchoTypeBox034 = SType.Object({
  requestId: SType.String({ minLength: 1 }),
  author: SType.Object({
    id: SType.Integer({ minimum: 1 }),
    username: SType.String({ minLength: 1 }),
    verified: SType.Boolean(),
  }),
  items: SType.Array(
    SType.Object({
      id: SType.Integer({ minimum: 1 }),
      text: SType.String({ minLength: 1, maxLength: 1000 }),
      tags: SType.Array(SType.String()),
      metrics: SType.Object({
        likes: SType.Integer({ minimum: 0 }),
        reposts: SType.Integer({ minimum: 0 }),
      }),
      nested: SType.Object({
        region: SType.Union([SType.Literal('us'), SType.Literal('eu'), SType.Literal('apac')]),
        flags: SType.Array(SType.Boolean()),
      }),
    }),
    { minItems: 1, maxItems: 5000 },
  ),
});
const checkTB034 = TypeCompiler.Compile(EchoTypeBox034);

export function validateEchoFast(raw: unknown): EchoValidateInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const requestId = r.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;

  const author = r.author as Record<string, unknown> | undefined;
  if (typeof author !== 'object' || author === null) return null;
  const aid = author.id;
  if (typeof aid !== 'number' || !Number.isSafeInteger(aid) || aid < 1) return null;
  const username = author.username;
  if (typeof username !== 'string' || username.length === 0) return null;
  if (typeof author.verified !== 'boolean') return null;

  const items = r.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 5000) return null;

  for (let i = 0; i < items.length; i++) {
    const it = items[i] as Record<string, unknown> | null;
    if (typeof it !== 'object' || it === null) return null;
    const id = it.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
    const text = it.text;
    if (typeof text !== 'string' || text.length < 1 || text.length > 1000) return null;
    const tags = it.tags;
    if (!Array.isArray(tags)) return null;
    for (let j = 0; j < tags.length; j++) {
      if (typeof tags[j] !== 'string') return null;
    }
    const metrics = it.metrics as Record<string, unknown> | null;
    if (typeof metrics !== 'object' || metrics === null) return null;
    const likes = metrics.likes;
    const reposts = metrics.reposts;
    if (
      typeof likes !== 'number' || !Number.isSafeInteger(likes) || likes < 0 ||
      typeof reposts !== 'number' || !Number.isSafeInteger(reposts) || reposts < 0
    ) return null;
    const nested = it.nested as Record<string, unknown> | null;
    if (typeof nested !== 'object' || nested === null) return null;
    const reg = nested.region;
    if (reg !== 'us' && reg !== 'eu' && reg !== 'apac') return null;
    const flags = nested.flags;
    if (!Array.isArray(flags)) return null;
    for (let j = 0; j < flags.length; j++) {
      if (typeof flags[j] !== 'boolean') return null;
    }
  }
  return raw as EchoValidateInput;
}

const JSON_CT = { 'content-type': 'application/json' } as const;
function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}

function echoCompute(data: EchoValidateInput): EchoValidateOutput {
  let checksum = 0;
  const items = data.items;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    checksum += it.id + it.metrics.likes;
  }
  return { ok: true, count: items.length, checksum, data };
}

const mode = Deno.env.get('BENCH_MODE') ?? 'raw-map-rou3';
const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);

function startRawMapRou3() {
  const router = createRouter<(req: Request, params?: Record<string, string>) => Response | Promise<Response>>();
  const handleDynamicPing = (_req: Request, params?: Record<string, string>) =>
    jsonResp({ ok: true, id: params?.id ?? '0' });
  addRoute(router, 'GET', '/items/:id', handleDynamicPing);
  addRoute(router, 'GET', '/users/:org/projects/:id', handleDynamicPing);

  const staticRoutes = new Map<string, (req: Request) => Response | Promise<Response>>();
  staticRoutes.set('GET /up', () => jsonResp({ ok: true }));
  staticRoutes.set('GET /public/ping', () => jsonResp({ ok: true }));

  Deno.serve({ port, hostname: '0.0.0.0' }, (req) => {
    const url = req.url;
    const q = url.indexOf('?', 12);
    const pathStart = url.indexOf('/', 8);
    const path = q === -1 ? url.slice(pathStart) : url.slice(pathStart, q);
    const hit = staticRoutes.get(`${req.method} ${path}`);
    if (hit) return hit(req);
    const m = findRoute(router, req.method, path);
    if (m) return m.data(req, m.params);
    return jsonResp({ error: 'NOT_FOUND' }, 404);
  });
}

function startRou3Only() {
  const router = createRouter<(req: Request, params?: Record<string, string>) => Response | Promise<Response>>();
  addRoute(router, 'GET', '/up', () => jsonResp({ ok: true }));
  addRoute(router, 'GET', '/public/ping', () => jsonResp({ ok: true }));
  addRoute(router, 'GET', '/items/:id', (_req, p) => jsonResp({ ok: true, id: p?.id }));
  addRoute(router, 'GET', '/users/:org/projects/:id', (_req, p) => jsonResp({ ok: true, id: p?.id }));
  Deno.serve({ port, hostname: '0.0.0.0' }, (req) => {
    const url = req.url;
    const q = url.indexOf('?', 12);
    const pathStart = url.indexOf('/', 8);
    const path = q === -1 ? url.slice(pathStart) : url.slice(pathStart, q);
    const m = findRoute(router, req.method, path);
    if (m) return m.data(req, m.params);
    return jsonResp({ error: 'NOT_FOUND' }, 404);
  });
}

function startHono(app: {
  get: (p: string, h: (c: { req: { param: (k: string) => string }; json: (b: unknown, s?: number) => Response }) => Response) => unknown;
  fetch: (r: Request) => Response | Promise<Response>;
}) {
  app.get('/up', (c) => c.json({ ok: true }, 200));
  app.get('/public/ping', (c) => c.json({ ok: true }, 200));
  app.get('/items/:id', (c) => c.json({ ok: true, id: c.req.param('id') }, 200));
  app.get('/users/:org/projects/:id', (c) => c.json({ ok: true, id: c.req.param('id') }, 200));
  Deno.serve({ port, hostname: '0.0.0.0' }, (req) => app.fetch(req));
}

function startValidator(kind: 'zod4' | 'tb1' | 'tb034' | 'compiled-ts') {
  Deno.serve({ port, hostname: '0.0.0.0' }, async (req) => {
    const url = req.url;
    const pathStart = url.indexOf('/', 8);
    const path = url.slice(pathStart);
    if (req.method === 'GET' && path === '/up') return jsonResp({ ok: true });
    if (req.method === 'POST' && path === '/echo/validate') {
      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return jsonResp({ code: 'VALIDATION_ERROR' }, 400);
      }
      if (kind === 'zod4') {
        const p = EchoValidateInputSchema.safeParse(raw);
        if (!p.success) return jsonResp({ code: 'VALIDATION_ERROR' }, 400);
        return jsonResp(echoCompute(p.data), 200);
      }
      if (kind === 'tb1') {
        if (!checkTB1.Check(raw)) return jsonResp({ code: 'VALIDATION_ERROR' }, 400);
        return jsonResp(echoCompute(raw as EchoValidateInput), 200);
      }
      if (kind === 'tb034') {
        if (!checkTB034.Check(raw)) return jsonResp({ code: 'VALIDATION_ERROR' }, 400);
        return jsonResp(echoCompute(raw as EchoValidateInput), 200);
      }
      const valid = validateEchoFast(raw);
      if (!valid) return jsonResp({ code: 'VALIDATION_ERROR' }, 400);
      return jsonResp(echoCompute(valid), 200);
    }
    return jsonResp({ error: 'NOT_FOUND' }, 404);
  });
}

async function startOrpc(kind: 'netscript-service' | 'orpc117-full' | 'orpc117-optout') {
  if (kind === 'netscript-service') {
    const contract = {
      v1: {
        ping: baseContract.route({ method: 'GET', path: '/ping' }).output(z.object({ ok: z.boolean() })),
        echo: baseContract.route({ method: 'POST', path: '/echo/validate' })
          .input(EchoValidateInputSchema)
          .output(EchoValidateOutputSchema),
      },
    };
    const impl = implement(contract.v1);
    const router = {
      v1: {
        ping: impl.ping.handler(() => ({ ok: true })),
        echo: impl.echo.handler(({ input }) => echoCompute(input)),
      },
    };
    await createService(router, { name: 'dep-bench', version: '1.0.0' })
      .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc', traceContext: true })
      .route('get', '/up', (c) => c.json({ ok: true }, 200))
      .serve({ port, hostname: '0.0.0.0' });
    return;
  }

  const ping = os.route({ method: 'GET', path: '/ping' }).output(z.object({ ok: z.boolean() })).handler(() => ({ ok: true }));
  const echo = os.route({ method: 'POST', path: '/echo/validate' }).input(EchoValidateInputSchema).output(EchoValidateOutputSchema).handler(({ input }) => echoCompute(input));
  const plugins = kind === 'orpc117-full' ? [new CORSPlugin(), new ZodCoercion()] : [];
  const handler = new OpenAPIHandler({ ping, echo }, { plugins });
  Deno.serve({ port, hostname: '0.0.0.0' }, async (req) => {
    if (req.url.endsWith('/up')) return jsonResp({ ok: true });
    const { matched, response } = await handler.handle(req, { prefix: '/api/v1', context: {} });
    return matched ? response : jsonResp({ error: 'NOT_FOUND' }, 404);
  });
}

if (mode === 'raw-map-rou3') startRawMapRou3();
else if (mode === 'rou3-only') startRou3Only();
else if (mode === 'hono-422') startHono(new Hono422() as never);
else if (mode === 'hono-5rc') startHono(new Hono5Rc() as never);
else if (mode === 'val-zod4') startValidator('zod4');
else if (mode === 'val-tb1') startValidator('tb1');
else if (mode === 'val-tb034') startValidator('tb034');
else if (mode === 'val-compiled') startValidator('compiled-ts');
else if (mode === 'orpc-netscript') await startOrpc('netscript-service');
else if (mode === 'orpc-117-full') await startOrpc('orpc117-full');
else if (mode === 'orpc-117-optout') await startOrpc('orpc117-optout');
else throw new Error(`Unknown BENCH_MODE=${mode}`);
