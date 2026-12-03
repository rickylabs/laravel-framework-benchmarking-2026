// 10,000-op microbenchmark: Deno.env.get, Deno.stat, Deno.readTextFile via Fly Leaf vs native runtime API
const OPS = 10_000;
const targetFile = '/app/shared-handler.mjs';
const rt = globalThis.Ant ? 'ant' : globalThis.Deno ? 'deno' : globalThis.Bun ? 'bun' : 'node';

async function benchSync(label, fn) {
  for (let i = 0; i < 500; i++) fn();
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < OPS; i++) {
    const r = fn();
    acc += typeof r === 'string' ? r.length : r ? 1 : 0;
  }
  const ms = performance.now() - t0;
  return { label, ops: OPS, totalMs: Number(ms.toFixed(2)), nsPerOp: Number(((ms * 1e6) / OPS).toFixed(1)), acc };
}

async function benchAsync(label, fn) {
  for (let i = 0; i < 200; i++) await fn();
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < OPS; i++) {
    const r = await fn();
    acc += typeof r === 'string' ? r.length : r?.size ?? 1;
  }
  const ms = performance.now() - t0;
  return { label, ops: OPS, totalMs: Number(ms.toFixed(2)), usPerOp: Number(((ms * 1e3) / OPS).toFixed(2)), acc };
}

const out = { runtime: rt, native: {}, flyLeaf: {} };

// Native runtime APIs
if (rt === 'deno') {
  Deno.env.set('MICRO_KEY', 'val_12345');
  out.native.envGet = await benchSync('Deno.env.get', () => Deno.env.get('MICRO_KEY'));
  out.native.stat = await benchAsync('Deno.stat', () => Deno.stat(targetFile));
  out.native.readTextFile = await benchAsync('Deno.readTextFile', () => Deno.readTextFile(targetFile));
} else if (rt === 'node') {
  const fsp = await import('node:fs/promises');
  process.env.MICRO_KEY = 'val_12345';
  out.native.envGet = await benchSync('process.env', () => process.env.MICRO_KEY);
  out.native.stat = await benchAsync('fs/promises.stat', () => fsp.stat(targetFile));
  out.native.readTextFile = await benchAsync('fs/promises.readFile', () => fsp.readFile(targetFile, 'utf8'));
} else if (rt === 'bun') {
  const fsp = await import('node:fs/promises');
  process.env.MICRO_KEY = 'val_12345';
  out.native.envGet = await benchSync('process.env', () => process.env.MICRO_KEY);
  out.native.stat = await benchAsync('fs/promises.stat', () => fsp.stat(targetFile));
  out.native.readTextFile = await benchAsync('Bun.file.text', () => Bun.file(targetFile).text());
} else if (rt === 'ant') {
  const fsp = await import('node:fs/promises');
  process.env.MICRO_KEY = 'val_12345';
  out.native.envGet = await benchSync('process.env', () => process.env.MICRO_KEY);
  out.native.stat = await benchAsync('fs/promises.stat', () => fsp.stat(targetFile));
  out.native.readTextFile = await benchAsync('fs/promises.readFile', () => fsp.readFile(targetFile, 'utf8'));
}

// Fly Leaf API (if present at /app/fly-leaf/leaf.full.mjs)
try {
  const LeafMod = await import('/app/fly-leaf/leaf.full.mjs');
  await new Promise((r) => setTimeout(r, 0));
  const Leaf = LeafMod.default ?? LeafMod;
  Leaf.env.set('MICRO_KEY', 'val_12345');
  out.flyLeaf.backend = Leaf.version?.backend;
  out.flyLeaf.envGet = await benchSync('Leaf.env.get', () => Leaf.env.get('MICRO_KEY'));
  out.flyLeaf.stat = await benchAsync('Leaf.stat', () => Leaf.stat(targetFile));
  out.flyLeaf.readTextFile = await benchAsync('Leaf.readTextFile', () => Leaf.readTextFile(targetFile));
} catch (err) {
  out.flyLeaf.error = String(err);
}

console.log(JSON.stringify(out));
process.exit?.(0);
