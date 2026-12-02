import { assertEquals } from "jsr:@std/assert@^1.0.14";
import {
  defaultWave2OutDir,
  getWave2CpuPlan,
  loadWave2Stacks,
  resolveWave2DockerHost,
  resolveWave2Target,
} from "./run-wave2.ts";
import { runS1 } from "./s1-driver.ts";
import { runS2 } from "./s2-driver.ts";
import { runS8 } from "./s8-driver.ts";

const ALLOWED_CPUS = new Set([2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15]);

Deno.test("Wave2 stacks.json resolves all 14 targets and DinD CPU pinning", async () => {
  const cpu = getWave2CpuPlan();
  assertEquals(cpu.appCpuSet, "2");
  assertEquals(cpu.browserCpuSet, "3,11");
  for (
    const part of [
      ...cpu.appCpuSet.split(","),
      ...cpu.infraCpuSet.split(","),
      ...cpu.browserCpuSet.split(","),
      ...cpu.k6CpuSet.split(","),
    ]
  ) {
    if (!ALLOWED_CPUS.has(Number(part))) {
      throw new Error(`Disallowed DinD CPU ${part}`);
    }
  }

  const prev = Deno.env.get("DOCKER_HOST");
  try {
    Deno.env.set("DOCKER_HOST", "tcp://netscript-dind:2375");
    assertEquals(resolveWave2DockerHost(), "tcp://framework-bench-dind:2375");
  } finally {
    if (prev !== undefined) Deno.env.set("DOCKER_HOST", prev);
    else Deno.env.delete("DOCKER_HOST");
  }

  const sf = await loadWave2Stacks();
  assertEquals(Object.keys(sf.targets).length, 14);
  for (const id of Object.keys(sf.targets)) {
    const resolved = await resolveWave2Target(id);
    assertEquals(resolved.id, id);
  }
  assertEquals(
    defaultWave2OutDir("s1", "netscript-s1", "1").endsWith(
      "results/subsystems/wave2/s1/netscript-s1/run-1",
    ),
    true,
  );
});

Deno.test("S1 driver checks SSR HTML, detail 200/404, chunked streaming, and SSR load against mock", async () => {
  const chirpsHtml = Array.from({ length: 50 }, (_, idx) => {
    const id = idx + 1;
    const author = `author${1 + ((id - 1) % 10)}`;
    return `<li data-testid="chirp-item">Chirp ${id} by ${author}</li>`;
  }).join("");

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/up") return Response.json({ ok: true });
    if (url.pathname === "/") {
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta name="description" content="S1 test"></head><body><header><h1>S1 Feed</h1></header><main><input data-testid="filter-input"><span data-testid="visible-count">50</span><ul data-testid="chirp-list">${chirpsHtml}</ul><div data-testid="live-feed"></div></main></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (url.pathname === "/chirps/1") {
      return new Response(
        `<main><h1>Chirp 1</h1><p>author1</p></main>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (url.pathname === "/stream") {
      const delay = Number(url.searchParams.get("delayMs") ?? 80);
      const enc = new TextEncoder();
      const body = new ReadableStream({
        async start(ctrl) {
          ctrl.enqueue(
            enc.encode(
              `<main><h1 data-testid="stream-shell">Shell</h1>`,
            ),
          );
          await new Promise((r) => setTimeout(r, delay));
          ctrl.enqueue(
            enc.encode(
              `<section data-testid="deferred-activity">Loaded</section></main>`,
            ),
          );
          ctrl.close();
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  const addr = server.addr as Deno.NetAddr;
  try {
    const res = await runS1({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      ssrConcurrency: 4,
      ssrDurationMs: 250,
      deferDelayMs: 80,
      runLighthouseAudit: () =>
        Promise.resolve({
          playwright: { domCheck: { filterPassed: true } },
        }),
      measureColdStart: () => Promise.resolve({ trials: 2, p50Ms: 120 }),
    });
    assertEquals(res.track, "s1");
    assertEquals(res.passed, true);
    assertEquals(res.streamingCheck.shellBeforeDeferred, true);
  } finally {
    await server.shutdown();
  }
});

Deno.test("S2 driver verifies AuthN, cache MISS/HIT/invalidate, and 3-hop traceparent forwarding", async () => {
  const cache = new Map<number, unknown>();
  let cacheHits = 0;
  let cacheMisses = 0;
  let internalHops = 0;

  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1" },
    async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/up") return Response.json({ ok: true });
      if (url.pathname === "/stats") {
        return Response.json({
          mode: "in-process",
          cacheHits,
          cacheMisses,
          internalHops,
        });
      }
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== "Bearer tok-reader") {
        return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
      }
      if (url.pathname === "/bff/invalidate" && req.method === "POST") {
        const body = await req.json() as { authorId: number };
        cache.delete(body.authorId);
        return Response.json({ invalidated: true, authorId: body.authorId });
      }
      if (url.pathname === "/bff/dashboard") {
        const authorId = Number(url.searchParams.get("authorId") ?? "0");
        if (!Number.isInteger(authorId) || authorId < 1 || authorId > 10) {
          return Response.json({ code: "VALIDATION_ERROR" }, { status: 422 });
        }
        const bypass = url.searchParams.get("bypassCache") === "1";
        if (!bypass && cache.has(authorId)) {
          cacheHits++;
          return Response.json(cache.get(authorId), {
            headers: { "x-cache": "HIT" },
          });
        }
        if (!bypass) cacheMisses++;
        internalHops += 3;
        const tp = req.headers.get("traceparent") ??
          "00-00000000000000000000000000000000-0000000000000000-01";
        const traceId = tp.split("-")[1] ?? "";
        const payload = {
          authorId,
          mode: "in-process",
          cache: bypass ? "BYPASS" : "MISS",
          authorStats: {
            authorId,
            username: `author${authorId}`,
            chirpCount: 20,
            followersCount: 100,
            likesTotal: 500,
          },
          feed: Array.from(
            { length: 20 },
            (_, i) => ({ id: i + 1, text: `Chirp ${i + 1}`, authorId }),
          ),
          unreadCount: 3,
          traceparent: tp,
          hops: [
            { service: "feed", traceId, authorized: true },
            { service: "author-stats", traceId, authorized: true },
            { service: "notifications", traceId, authorized: true },
          ],
        };
        if (!bypass) cache.set(authorId, payload);
        return Response.json(payload, {
          headers: { "x-cache": bypass ? "BYPASS" : "MISS" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  );

  const addr = server.addr as Deno.NetAddr;
  try {
    const res = await runS2({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      concurrency: 4,
      durationMs: 250,
    });
    assertEquals(res.track, "s2");
    assertEquals(res.passed, true);
    assertEquals(res.cacheAndTracingCheck.traceForwarded, true);
  } finally {
    await server.shutdown();
  }
});

Deno.test("S8 driver verifies RBAC 401/403, token issuance, SSE revocation <= 2s, and baseline bursts", async () => {
  const revoked = new Set<string>();
  const minted = new Map<string, { sub: string; role: string }>();
  const streams = new Set<
    { token: string; close: () => void; send: (s: number, t: string) => void }
  >();
  let seq = 0;
  let tokSeq = 0;
  let authorizedRequests = 0;
  let rejected401 = 0;
  let rejected403 = 0;

  const parseAuth = (req: Request, url: URL) => {
    const h = req.headers.get("authorization") ?? "";
    const tok = h.startsWith("Bearer ")
      ? h.slice(7).trim()
      : (url.searchParams.get("token") ?? "");
    if (!tok || revoked.has(tok)) return null;
    if (tok === "tok-reader") return { tok, sub: "usr-reader", role: "reader" };
    if (tok === "tok-writer") return { tok, sub: "usr-writer", role: "writer" };
    if (tok === "tok-admin") return { tok, sub: "usr-admin", role: "admin" };
    const m = minted.get(tok);
    return m ? { tok, ...m } : null;
  };

  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1" },
    async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/up" || url.pathname === "/public/ping") {
        return Response.json({ ok: true });
      }
      if (url.pathname === "/stats") {
        return Response.json({
          authorizedRequests,
          rejected401,
          rejected403,
          activeStreams: streams.size,
          revokedCount: revoked.size,
        });
      }
      if (url.pathname === "/auth/issue" && req.method === "POST") {
        const b = await req.json() as { sub: string; role: string };
        const token = `jwt.mock.${++tokSeq}`;
        minted.set(token, { sub: b.sub, role: b.role });
        return Response.json({ token, sub: b.sub, role: b.role });
      }
      if (url.pathname === "/auth/revoke" && req.method === "POST") {
        const b = await req.json() as { token: string };
        revoked.add(b.token);
        for (const s of [...streams]) {
          if (s.token === b.token) s.close();
        }
        return Response.json({ revoked: true });
      }
      const user = parseAuth(req, url);
      if (!user) {
        rejected401++;
        return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
      }
      if (url.pathname === "/protected/chirps") {
        authorizedRequests++;
        return Response.json({
          principal: user.sub,
          role: user.role,
          items: [{ id: 1, text: "Chirp 1" }],
        });
      }
      if (url.pathname === "/protected/admin") {
        if (user.role !== "admin") {
          rejected403++;
          return Response.json({ code: "FORBIDDEN" }, { status: 403 });
        }
        authorizedRequests++;
        return Response.json({ principal: user.sub, role: "admin", ok: true });
      }
      if (url.pathname === "/protected/publish" && req.method === "POST") {
        if (user.role !== "writer" && user.role !== "admin") {
          rejected403++;
          return Response.json({ code: "FORBIDDEN" }, { status: 403 });
        }
        authorizedRequests++;
        const b = await req.json() as { text: string };
        const s = ++seq;
        for (const sub of streams) sub.send(s, b.text);
        return Response.json({ ok: true, seq: s });
      }
      if (url.pathname === "/protected/stream") {
        authorizedRequests++;
        const enc = new TextEncoder();
        let entry: {
          token: string;
          close: () => void;
          send: (s: number, t: string) => void;
        };
        const body = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode(": connected\n\n"));
            entry = {
              token: user.tok,
              close: () => {
                streams.delete(entry);
                try {
                  ctrl.close();
                } catch {
                  // ignore
                }
              },
              send: (s, t) => {
                ctrl.enqueue(
                  enc.encode(
                    `id: ${s}\ndata: ${
                      JSON.stringify({ seq: s, text: t })
                    }\n\n`,
                  ),
                );
              },
            };
            streams.add(entry);
          },
          cancel() {
            streams.delete(entry);
          },
        });
        return new Response(body, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  );

  const addr = server.addr as Deno.NetAddr;
  try {
    const res = await runS8({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      concurrency: 4,
      durationMs: 250,
    });
    assertEquals(res.track, "s8");
    assertEquals(res.passed, true);
    assertEquals(res.revocationCheck.passed, true);
  } finally {
    for (const s of [...streams]) s.close();
    await server.shutdown();
  }
});
