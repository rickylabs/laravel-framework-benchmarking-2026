import { Hono } from 'jsr:@hono/hono@4.13.23';
const app = new Hono();
app.get('/up', (c) => c.json({ ok: true }, 200));
app.get('/public/ping', (c) => c.json({ ok: true }, 200));
app.get('/items/:id', (c) => c.json({ ok: true, id: c.req.param('id') }, 200));
app.get('/users/:org/projects/:id', (c) => c.json({ ok: true, id: c.req.param('id') }, 200));
Deno.serve({ port: Number.parseInt(Deno.env.get('PORT') ?? '8000', 10), hostname: '0.0.0.0' }, (req) => app.fetch(req));
