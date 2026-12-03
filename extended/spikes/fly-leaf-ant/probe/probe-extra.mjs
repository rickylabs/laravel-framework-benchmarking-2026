import net from 'node:net';

const rt = globalThis.Ant ? 'ant' : globalThis.Deno ? 'deno' : globalThis.Bun ? 'bun' : 'node';
const out = { runtime: rt };

// 1. Test dynamic import('npm:zod') and import('jsr:@std/path')
try {
  await import('npm:zod@^4.6.7');
  out.npmSpecifier = true;
} catch (e) {
  out.npmSpecifier = String(e.message || e);
}
try {
  await import('jsr:@std/path@^1');
  out.jsrSpecifier = true;
} catch (e) {
  out.jsrSpecifier = String(e.message || e);
}

// 2. Test ioredis actual TCP wire roundtrip against mock RESP server on 127.0.0.1
try {
  const port = 19800 + Math.floor(Math.random() * 100);
  const srv = net.createServer((sock) => {
    sock.on('data', (chunk) => {
      const s = chunk.toString();
      if (s.includes('PING')) sock.write('+PONG\r\n');
      else if (s.includes('CLIENT') || s.includes('HELLO')) sock.write('+OK\r\n');
      else sock.write('+OK\r\n');
    });
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  const mod = await import('ioredis');
  const Redis = mod.default || mod.Redis;
  const r = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: false });
  const pong = await Promise.race([
    r.ping(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('ioredis ping timeout')), 2000)),
  ]);
  r.disconnect();
  srv.close();
  out.ioredisWirePing = pong;
} catch (e) {
  out.ioredisWirePing = String(e);
}

// 3. Test pg Client connecting to mock PG TCP server (verifies startup packet reaches socket!)
try {
  const port = 19900 + Math.floor(Math.random() * 100);
  let gotStartup = false;
  const srv = net.createServer((sock) => {
    sock.once('data', (buf) => {
      gotStartup = buf.length > 8;
      // Send ErrorResponse ('E') so client rejects cleanly instead of hanging
      const msg = Buffer.from('SERROR\0C28000\0Mmock_auth_reject\0\0');
      const hdr = Buffer.alloc(5);
      hdr[0] = 0x45; // 'E'
      hdr.writeInt32BE(msg.length + 4, 1);
      sock.write(Buffer.concat([hdr, msg]));
      sock.end();
    });
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  const pgMod = await import('pg');
  const Client = pgMod.Client || pgMod.default?.Client;
  const c = new Client({ host: '127.0.0.1', port, user: 'u', database: 'd', connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
  } catch (e) {
    out.pgWireStartup = { gotStartup, err: e.message || String(e) };
  }
  await c.end().catch(() => {});
  srv.close();
} catch (e) {
  out.pgWireStartup = String(e);
}

// 4. Test process.on('SIGTERM') natively
try {
  const fn = () => {};
  process.on('SIGUSR1', fn);
  process.off('SIGUSR1', fn);
  out.processOnSignal = true;
} catch (e) {
  out.processOnSignal = String(e);
}

// 5. Check Ant.cron if Ant
if (globalThis.Ant?.cron) {
  try {
    out.antCronType = typeof Ant.cron;
  } catch (e) { out.antCronType = String(e); }
}

console.log(JSON.stringify(out));
process.exit?.(0);
