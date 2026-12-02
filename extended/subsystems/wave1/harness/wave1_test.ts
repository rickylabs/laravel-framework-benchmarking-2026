import { assertEquals } from "jsr:@std/assert@^1.0.14";
import {
  defaultWave1OutDir,
  getWave1CpuPlan,
  loadWave1Stacks,
  resolveWave1DockerHost,
  resolveWave1Target,
} from "./run-wave1.ts";
import { runS4 } from "./s4-driver.ts";
import { runS5 } from "./s5-driver.ts";
import { runS7 } from "./s7-driver.ts";
import { runS9 } from "./s9-driver.ts";

const ALLOWED_CPUS = new Set([2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15]);

Deno.test("Wave1 stacks.json resolves all targets, Garnet Lua flags, and DinD CPU pinning", async () => {
  const cpu = getWave1CpuPlan();
  assertEquals(cpu.appCpuSet, "2");
  assertEquals(cpu.appCpus, "1.0");
  for (
    const part of [...cpu.appCpuSet.split(","), ...cpu.infraCpuSet.split(",")]
  ) {
    if (!ALLOWED_CPUS.has(Number(part))) {
      throw new Error(`Disallowed DinD CPU ${part}`);
    }
  }

  const prev = Deno.env.get("DOCKER_HOST");
  try {
    Deno.env.set("DOCKER_HOST", "tcp://netscript-dind:2375");
    assertEquals(resolveWave1DockerHost(), "tcp://framework-bench-dind:2375");
  } finally {
    if (prev !== undefined) Deno.env.set("DOCKER_HOST", prev);
    else Deno.env.delete("DOCKER_HOST");
  }

  const sf = await loadWave1Stacks();
  assertEquals(sf.sidecarPresets.garnet.cmd, [
    "--lua",
    "--lua-transaction-mode",
  ]);
  for (const id of Object.keys(sf.targets)) {
    const resolved = await resolveWave1Target(id);
    assertEquals(resolved.id, id);
  }
  const nsS4 = await resolveWave1Target("netscript-s4-deno-kv");
  assertEquals(
    nsS4.dockerfileAbs.endsWith(
      "extended/subsystems/wave1/netscript/docker/Dockerfile.s4",
    ),
    true,
  );
  const nsS9 = await resolveWave1Target("netscript-s9-prisma-pg");
  assertEquals(
    nsS9.dockerfileAbs.endsWith(
      "extended/subsystems/wave1/netscript/docker/Dockerfile.s9",
    ),
    true,
  );
  assertEquals(nsS9.migrateCmd, ["migrate"]);
  assertEquals(
    defaultWave1OutDir("s4", "netscript-s4-deno-kv", "1").endsWith(
      "results/subsystems/wave1/s4/netscript-s4-deno-kv/run-1",
    ),
    true,
  );
});

Deno.test("S4 driver verifies ingest, drain, poison DLQ, and chaos recovery against mock", async () => {
  let enqueued = 0;
  let processed = 0;
  let deadLettered = 0;
  let inFlight = 0;
  let seq = 1;
  const dlqItems: Array<
    { messageId: string; attempts: number; lastError: string; payload: unknown }
  > = [];
  const pendingRecovery: number[] = [];

  const handler = async (req: Request) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/up") {
      return Response.json({ ok: true });
    }
    if (req.method === "POST" && url.pathname === "/enqueue") {
      const body = await req.json() as {
        payload?: unknown;
        workMs?: number;
        poison?: boolean;
      };
      const messageId = `msg-${seq++}`;
      enqueued++;
      inFlight++;
      const workMs = Number(body.workMs ?? 0);
      if (body.poison) {
        setTimeout(() => {
          inFlight = Math.max(0, inFlight - 1);
          deadLettered++;
          dlqItems.push({
            messageId,
            attempts: 3,
            lastError: "poison job error",
            payload: body.payload,
          });
        }, 15);
      } else if (workMs >= 300) {
        // Simulate mid-flight hold until chaos restart triggers reclaim
        pendingRecovery.push(1);
        setTimeout(() => {
          if (pendingRecovery.length > 0) {
            pendingRecovery.pop();
            inFlight = Math.max(0, inFlight - 1);
            processed++;
          }
        }, 80);
      } else {
        setTimeout(() => {
          inFlight = Math.max(0, inFlight - 1);
          processed++;
        }, Math.max(1, workMs));
      }
      return Response.json({ messageId }, { status: 202 });
    }
    if (req.method === "GET" && url.pathname === "/stats") {
      return Response.json({
        enqueued,
        processed,
        deadLettered,
        inFlight,
        latencyMs: { p50: 1.5, p95: 3.0, p99: 4.5 },
      });
    }
    if (req.method === "GET" && url.pathname === "/dlq") {
      return Response.json({ items: dlqItems });
    }
    return new Response("Not Found", { status: 404 });
  };

  const server1 = Deno.serve({ port: 0, hostname: "127.0.0.1" }, handler);
  let server2: Deno.HttpServer | undefined;

  const addr1 = server1.addr as Deno.NetAddr;
  try {
    const res = await runS4({
      baseUrl: `http://127.0.0.1:${addr1.port}`,
      ingestSteps: [50, 100],
      stepDurationMs: 250,
      drainZeroCount: 20,
      drainFiveCount: 15,
      killCmd: "true",
      restartCmd: "true",
      refreshBaseUrl: async () => {
        await server1.shutdown();
        server2 = Deno.serve({ port: 0, hostname: "127.0.0.1" }, handler);
        const addr2 = server2.addr as Deno.NetAddr;
        return `http://127.0.0.1:${addr2.port}`;
      },
    });
    assertEquals(res.track, "s4");
    assertEquals(res.poisonDlq.passed, true);
    assertEquals(res.chaosKillRecovery?.passed, true);
  } finally {
    await server1.shutdown().catch(() => {});
    if (server2) await server2.shutdown().catch(() => {});
  }
});

Deno.test("S5 driver measures deterministic CPU digest, I/O fan-out, and /up jitter", async () => {
  let cpuCompleted = 0;
  let ioCompleted = 0;

  function runCpuKernel(iterations: number): number {
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < iterations; i++) {
      h ^= i >>> 0;
      h = Math.imul(h, 0x01000193) >>> 0;
      h ^= h >>> 13;
    }
    return h >>> 0;
  }

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/up") {
      return Response.json({ ok: true });
    }
    if (req.method === "POST" && url.pathname === "/jobs/cpu") {
      const body = await req.json() as { iterations?: number };
      const iters = Number(body.iterations ?? 2_000_000);
      const t0 = performance.now();
      const digest = runCpuKernel(iters);
      cpuCompleted++;
      return Response.json({
        ok: true,
        mode: "worker-pool",
        iterations: iters,
        digest,
        durationMs: Math.round(performance.now() - t0),
      });
    }
    if (req.method === "POST" && url.pathname === "/jobs/io") {
      const body = await req.json() as { delayMs?: number };
      const delayMs = Number(body.delayMs ?? 10);
      await new Promise((r) => setTimeout(r, delayMs));
      ioCompleted++;
      return Response.json({ ok: true, delayMs, durationMs: delayMs });
    }
    if (req.method === "GET" && url.pathname === "/stats") {
      return Response.json({
        cpuCompleted,
        ioCompleted,
        activeWorkers: 4,
        workerMode: "worker-pool",
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  const addr = server.addr as Deno.NetAddr;
  try {
    const res = await runS5({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      cpuConcurrency: 2,
      cpuIterations: 50_000,
      cpuDurationMs: 250,
      ioTiers: [1, 8],
      ioDurationMs: 250,
      ioDelayMs: 5,
    });
    assertEquals(res.track, "s5");
    assertEquals(res.cpuSaturation.digestConsistent, true);
    assertEquals(res.ioFanOut.length, 2);
  } finally {
    await server.shutdown();
  }
});

Deno.test("S7 driver verifies SSE fan-out, RSS sampling, Last-Event-ID resume, and revocation <= 2s", async () => {
  let seq = 0;
  const events: Array<{ seq: number; payload: unknown }> = [];
  const revoked = new Set<string>();
  const clients = new Set<
    { token: string; send: (s: number, p: unknown) => void; close: () => void }
  >();

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/up") {
      return Response.json({ ok: true });
    }
    if (req.method === "GET" && url.pathname === "/stats") {
      return Response.json({
        subscribers: clients.size,
        published: seq,
        lastSeq: seq,
        revokedCount: revoked.size,
      });
    }
    if (req.method === "GET" && url.pathname === "/stream") {
      const token = url.searchParams.get("token") ?? "";
      if (!token || revoked.has(token)) {
        return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
      }
      const afterRaw = req.headers.get("last-event-id") ??
        url.searchParams.get("after");
      const afterSeq = afterRaw ? Number(afterRaw) : null;
      let ref: {
        token: string;
        send: (s: number, p: unknown) => void;
        close: () => void;
      } | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          const enc = new TextEncoder();
          ctrl.enqueue(enc.encode(": connected\n\n"));
          const send = (s: number, p: unknown) => {
            try {
              ctrl.enqueue(
                enc.encode(
                  `id: ${s}\ndata: ${
                    JSON.stringify({ seq: s, payload: p })
                  }\n\n`,
                ),
              );
            } catch {
              if (ref) clients.delete(ref);
            }
          };
          if (afterSeq !== null && Number.isFinite(afterSeq)) {
            for (const ev of events) {
              if (ev.seq > afterSeq) send(ev.seq, ev.payload);
            }
          }
          ref = {
            token,
            send,
            close: () => {
              if (ref) clients.delete(ref);
              try {
                ctrl.close();
              } catch {
                // ignore
              }
            },
          };
          clients.add(ref);
        },
        cancel() {
          if (ref) clients.delete(ref);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        },
      });
    }
    if (req.method === "POST" && url.pathname === "/publish") {
      const body = await req.json() as { count?: number; payload?: unknown };
      const count = Number(body.count ?? 1);
      const firstSeq = seq + 1;
      for (let i = 0; i < count; i++) {
        const s = ++seq;
        events.push({ seq: s, payload: body.payload });
        for (const c of Array.from(clients)) c.send(s, body.payload);
      }
      return Response.json({ published: count, firstSeq, lastSeq: seq });
    }
    if (req.method === "POST" && url.pathname === "/revoke") {
      const body = await req.json() as { token: string };
      revoked.add(body.token);
      for (const c of Array.from(clients)) {
        if (c.token === body.token) c.close();
      }
      return Response.json({ revoked: true, token: body.token });
    }
    return new Response("Not Found", { status: 404 });
  });

  const addr = server.addr as Deno.NetAddr;
  try {
    let rssCalls = 0;
    const res = await runS7({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      tiers: [10, 25],
      messagesPerTier: 3,
      sampleRssMiB: () => Promise.resolve(30 + rssCalls++ * 2),
    });
    assertEquals(res.track, "s7");
    assertEquals(res.tiers.length, 2);
    assertEquals(res.tiers[0].missedDeliveries, 0);
    assertEquals(res.resumeCheck.passed, true);
    assertEquals(res.revocationCheck.passed, true);
  } finally {
    await server.shutdown();
  }
});

Deno.test("S9 driver validates correctness, FOR UPDATE counter linearity, and ops", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    text: `Chirp ${i + 1}`,
    author_id: 1 + (i % 10),
    attributes: {
      category: ["tech", "news", "ops", "bench"][i % 4],
      priority: 1 + (i % 5),
      verified: ((i + 1) % 2) === 0,
      region: ((i + 1) % 3) === 0 ? "eu" : "us",
    },
    counter: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    author: { id: 1 + (i % 10), username: `author${1 + (i % 10)}` },
  }));

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/up") {
      return Response.json({ ok: true });
    }
    const pkMatch = url.pathname.match(/^\/orm\/pk\/(\d+)$/);
    if (pkMatch && req.method === "GET") {
      const row = rows.find((r) => r.id === Number(pkMatch[1]));
      return row
        ? Response.json(row)
        : Response.json({ error: "not found" }, { status: 404 });
    }
    if (url.pathname === "/orm/page" && req.method === "GET") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const offset = (page - 1) * 50;
      return Response.json({
        items: rows.slice(offset, offset + 50),
        count: rows.length,
        page,
      });
    }
    if (url.pathname === "/orm/jsonb" && req.method === "GET") {
      const cat = url.searchParams.get("category") ?? "tech";
      const minP = Number(url.searchParams.get("minPriority") ?? "3");
      const matched = rows.filter((r) =>
        r.attributes.category === cat && r.attributes.priority >= minP
      ).slice(0, 25);
      return Response.json({ items: matched, count: matched.length });
    }
    if (url.pathname === "/orm/bulk" && req.method === "POST") {
      const body = await req.json().catch(() => ({})) as { count?: number };
      const count = Number(body.count ?? 100);
      for (let i = 0; i < count; i++) {
        rows.push({ ...rows[0], id: rows.length + 1, text: `Bulk ${i}` });
      }
      return Response.json({ inserted: count }, { status: 201 });
    }
    const lockMatch = url.pathname.match(/^\/orm\/lock\/(\d+)$/);
    if (lockMatch && req.method === "POST") {
      const row = rows.find((r) => r.id === Number(lockMatch[1]));
      if (!row) return Response.json({ error: "not found" }, { status: 404 });
      row.counter += 1;
      return Response.json({ id: row.id, counter: row.counter });
    }
    return new Response("Not Found", { status: 404 });
  });

  const addr = server.addr as Deno.NetAddr;
  try {
    const res = await runS9({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      concurrency: 4,
      bulkConcurrency: 2,
      durationMs: 200,
    });
    assertEquals(res.track, "s9");
    assertEquals(res.correctness.passed, true);
    assertEquals(res.ops.length, 5);
  } finally {
    await server.shutdown();
  }
});
