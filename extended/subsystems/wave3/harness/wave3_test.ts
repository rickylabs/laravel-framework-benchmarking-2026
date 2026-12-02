import { assertEquals } from "jsr:@std/assert@^1.0.14";
import {
  defaultWave3OutDir,
  getWave3CpuPlan,
  loadWave3Stacks,
  resolveWave3DockerHost,
  resolveWave3Target,
} from "./run-wave3.ts";
import { runS3 } from "./s3-driver.ts";
import { runS6 } from "./s6-driver.ts";
import { runS10S11 } from "./s10-s11-driver.ts";

const ALLOWED_CPUS = new Set([2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15]);

Deno.test("Wave3 stacks.json resolves all 13 targets, OTel collector preset, and DinD CPU pinning", async () => {
  const cpu = getWave3CpuPlan();
  assertEquals(cpu.appCpuSet, "2");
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
    assertEquals(resolveWave3DockerHost(), "tcp://framework-bench-dind:2375");
  } finally {
    if (prev !== undefined) Deno.env.set("DOCKER_HOST", prev);
    else Deno.env.delete("DOCKER_HOST");
  }

  const sf = await loadWave3Stacks();
  assertEquals(Object.keys(sf.targets).length, 13);
  assertEquals(
    sf.sidecarPresets["otel-collector"].image,
    "otel/opentelemetry-collector-contrib:latest",
  );
  for (const id of Object.keys(sf.targets)) {
    const resolved = await resolveWave3Target(id);
    assertEquals(resolved.id, id);
  }
  assertEquals(
    defaultWave3OutDir("s3", "netscript-s3-kv", "1").endsWith(
      "results/subsystems/wave3/s3/netscript-s3-kv/run-1",
    ),
    true,
  );
});

Deno.test("S3 driver validates 3-step happy path, step-3 compensation, and kill-9 crash recovery", async () => {
  interface MockSaga {
    sagaId: string;
    chirpId: string;
    status: "completed" | "compensated" | "running";
    stepsCompleted: string[];
    compensatedSteps: string[];
    attempts: number;
  }
  const sagas = new Map<string, MockSaga>();
  let completedSagas = 0;
  let compensatedSagas = 0;
  let runningSagas = 0;
  let reservedQuota = 0;
  let activeChirps = 0;
  let auditRecords = 0;
  let seq = 0;

  const handler = async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/up") return Response.json({ ok: true });
    if (url.pathname === "/stats") {
      return Response.json({
        completedSagas,
        compensatedSagas,
        runningSagas,
        reservedQuota,
        activeChirps,
        auditRecords,
        leakedQuota: runningSagas === 0 ? reservedQuota : 0,
      });
    }
    if (url.pathname === "/sagas/publish" && req.method === "POST") {
      const body = await req.json() as {
        chirpId: string;
        failStep3?: boolean;
        delayMs?: number;
        async?: boolean;
      };
      const sagaId = `saga-${++seq}`;
      if (body.async && (body.delayMs ?? 0) > 0) {
        runningSagas++;
        reservedQuota++;
        const rec: MockSaga = {
          sagaId,
          chirpId: body.chirpId,
          status: "running",
          stepsCompleted: ["reserve_quota"],
          compensatedSteps: [],
          attempts: 1,
        };
        sagas.set(sagaId, rec);
        setTimeout(() => {
          rec.stepsCompleted.push("persist_chirp", "notify_audit");
          rec.status = "completed";
          rec.attempts = 2;
          runningSagas = Math.max(0, runningSagas - 1);
          reservedQuota = Math.max(0, reservedQuota - 1);
          completedSagas++;
          activeChirps++;
          auditRecords++;
        }, 120);
        return Response.json(
          { sagaId, chirpId: body.chirpId, status: "running" },
          { status: 202 },
        );
      }
      if (body.failStep3) {
        compensatedSagas++;
        const rec: MockSaga = {
          sagaId,
          chirpId: body.chirpId,
          status: "compensated",
          stepsCompleted: ["reserve_quota", "persist_chirp"],
          compensatedSteps: ["release_chirp", "release_quota"],
          attempts: 1,
        };
        sagas.set(sagaId, rec);
        return Response.json(
          { sagaId, chirpId: body.chirpId, status: "compensated" },
          { status: 200 },
        );
      }
      completedSagas++;
      activeChirps++;
      auditRecords++;
      const rec: MockSaga = {
        sagaId,
        chirpId: body.chirpId,
        status: "completed",
        stepsCompleted: ["reserve_quota", "persist_chirp", "notify_audit"],
        compensatedSteps: [],
        attempts: 1,
      };
      sagas.set(sagaId, rec);
      return Response.json(
        { sagaId, chirpId: body.chirpId, status: "completed" },
        { status: 201 },
      );
    }
    if (url.pathname.startsWith("/sagas/")) {
      const id = decodeURIComponent(url.pathname.slice("/sagas/".length));
      const s = sagas.get(id);
      if (!s) return new Response("Not Found", { status: 404 });
      return Response.json(s);
    }
    return new Response("Not Found", { status: 404 });
  };

  const srv1 = Deno.serve({ port: 0, hostname: "127.0.0.1" }, handler);
  let srv2: Deno.HttpServer | undefined;
  const addr1 = srv1.addr as Deno.NetAddr;
  try {
    const res = await runS3({
      baseUrl: `http://127.0.0.1:${addr1.port}`,
      happyConcurrency: 4,
      happyDurationMs: 250,
      failCheckCount: 5,
      killCmd: "true",
      restartCmd: "true",
      refreshBaseUrl: async () => {
        await srv1.shutdown();
        srv2 = Deno.serve({ port: 0, hostname: "127.0.0.1" }, handler);
        return `http://127.0.0.1:${(srv2.addr as Deno.NetAddr).port}`;
      },
    });
    assertEquals(res.track, "s3");
    assertEquals(res.passed, true);
    assertEquals(res.chaosKillRecovery?.passed, true);
  } finally {
    await srv1.shutdown().catch(() => {});
    if (srv2) await srv2.shutdown().catch(() => {});
  }
});

Deno.test("S6 driver checks HMAC webhooks, watcher coalescing, and 2-replica singleton cron", async () => {
  const deliveries = new Set<string>();
  const secret = "wave3-webhook-secret";
  let watchBurst = { mutations: 0, settled: false };
  let r1Count = 2;
  const r2Count = 2;

  async function verifyHmac(rawBody: string, headerSig: string) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
    const expected = "sha256=" + Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return headerSig === expected;
  }

  function makeReplicaServer(replicaId: string) {
    return Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/up") return Response.json({ ok: true });
      if (url.pathname === "/webhooks/ingest" && req.method === "POST") {
        const raw = await req.text();
        const sig = req.headers.get("x-signature-256") ?? "";
        const ts = Number(req.headers.get("x-timestamp") ?? "0");
        const did = req.headers.get("x-delivery-id") ?? "";
        const now = Math.floor(Date.now() / 1000);
        if (
          !(await verifyHmac(raw, sig)) ||
          !Number.isFinite(ts) ||
          Math.abs(now - ts) > 60
        ) {
          return Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
        }
        const dup = deliveries.has(did);
        deliveries.add(did);
        return Response.json(
          { accepted: true, deliveryId: did, duplicate: dup },
          { status: dup ? 200 : 202 },
        );
      }
      if (url.pathname === "/watchers/burst" && req.method === "POST") {
        const b = await req.json() as { files?: number; mutations?: number };
        watchBurst = {
          mutations: b.mutations ?? 100,
          settled: false,
        };
        setTimeout(() => {
          watchBurst.settled = true;
        }, 40);
        return Response.json({
          started: true,
          files: b.files ?? 10,
          mutations: watchBurst.mutations,
        });
      }
      if (url.pathname === "/watchers/stats") {
        return Response.json({
          watchDir: "/tmp/wave3-watch",
          mutationsIssued: watchBurst.mutations,
          eventsSeen: watchBurst.settled ? watchBurst.mutations : 0,
          coalescedCount: watchBurst.settled ? 25 : 0,
          p50Ms: 2.5,
          p99Ms: 6.1,
          settled: watchBurst.settled,
        });
      }
      if (url.pathname === "/cron/stats") {
        const localExecutions = replicaId === "replica-1" ? r1Count : r2Count;
        const distinctTicks = r1Count + r2Count;
        return Response.json({
          replicaId,
          localExecutions,
          totalClusterExecutions: distinctTicks,
          distinctTicks,
          duplicateTickExecutions: 0,
          jitterMs: { p50: 1.8, p99: 4.4 },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
  }

  const s1 = makeReplicaServer("replica-1");
  const s2 = makeReplicaServer("replica-2");
  try {
    r1Count++;
    const res = await runS6({
      baseUrl: `http://127.0.0.1:${(s1.addr as Deno.NetAddr).port}`,
      replica2BaseUrl: `http://127.0.0.1:${(s2.addr as Deno.NetAddr).port}`,
      webhookConcurrency: 4,
      webhookDurationMs: 200,
      watchFiles: 10,
      watchMutations: 100,
      cronWaitMs: 50,
    });
    assertEquals(res.track, "s6");
    assertEquals(res.passed, true);
  } finally {
    await s1.shutdown();
    await s2.shutdown();
  }
});

Deno.test("S10/S11 driver measures payload validation tiers and OTel collector trace export tax", async () => {
  const exportedLines: string[] = [];

  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1" },
    async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/up") return Response.json({ ok: true });
      if (url.pathname === "/echo/validate" && req.method === "POST") {
        const b = await req.json() as {
          requestId?: string;
          author?: { id: number; username: string; verified: boolean };
          items?: Array<{
            id: number;
            text: string;
            tags: string[];
            metrics: { likes: number; reposts: number };
            nested: { region: string; flags: boolean[] };
          }>;
        };
        if (
          !b.requestId ||
          !Array.isArray(b.items) ||
          b.items.some((x) => !["us", "eu", "apac"].includes(x.nested?.region))
        ) {
          return Response.json({ code: "VALIDATION_ERROR" }, { status: 422 });
        }
        const tp = req.headers.get("traceparent");
        if (tp) {
          const traceId = tp.split("-")[1] ?? "";
          exportedLines.push(
            JSON.stringify({
              resourceSpans: [{
                scopeSpans: [{
                  spans: [{ traceId, spanId: "0011223344556677" }],
                }],
              }],
            }),
          );
        }
        const checksum = b.items.reduce(
          (sum, x) => sum + x.id + x.metrics.likes,
          0,
        );
        return Response.json({
          ok: true,
          count: b.items.length,
          checksum,
          data: b,
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  );

  const baseUrl = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
  try {
    const res = await runS10S11({
      concurrency: 4,
      durationMs: 180,
      runWithPhase: async (otelEnabled, fn) => {
        await fn({
          baseUrl,
          getAppMetrics: () =>
            Promise.resolve({
              peakCpuPct: otelEnabled ? 95 : 88,
              peakMemMiB: otelEnabled ? 140 : 120,
            }),
          collectTraces: otelEnabled
            ? () => Promise.resolve(exportedLines.join("\n"))
            : undefined,
        });
      },
    });
    assertEquals(res.track, "s10");
    assertEquals(res.passed, true);
    assertEquals(res.s11OtelTax.otlpVerified, true);
    assertEquals(res.s11OtelTax.memDeltaMiB, 20);
  } finally {
    await server.shutdown();
  }
});
