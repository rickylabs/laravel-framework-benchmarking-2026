import { assertEquals } from "jsr:@std/assert@^1.0.14";
import { join } from "jsr:@std/path@^1.0.8";

interface MockChirp {
  id: number;
  text: string;
  author_id: number;
  created_at: string;
  updated_at: string;
  status: "published" | "draft" | "compensated";
  tags?: string | null;
  author: { id: number; username: string };
}

Deno.test("conformance/suite.ts passes all 11 checks against compliant enterprise mock", async () => {
  const tmpDir = await Deno.makeTempDir();
  const tracesPath = join(tmpDir, "traces.jsonl");
  const flagFile = join(tmpDir, "v2-migrated");
  const outReportPath = join(tmpDir, "report.json");
  await Deno.writeTextFile(tracesPath, "");

  let nextId = 201;
  let nextSeq = 1;
  let v2Migrated = false;
  const chirps = new Map<number, MockChirp>();
  for (let i = 1; i <= 200; i++) {
    const authorId = 1 + ((i - 1) % 10);
    chirps.set(i, {
      id: i,
      text: `Chirp ${i}`,
      author_id: authorId,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "published",
      author: { id: authorId, username: `author${authorId}` },
    });
  }

  const idemStore = new Map<string, { payloadHash: string; chirpId: number }>();
  const quotaTimestamps = new Map<string, number[]>();
  const quotaWindowMs = 1000;
  const detailGen = new Map<number, number>();
  const revoked = new Set<string>();
  const auditStore = new Map<
    number,
    { chirp_id: number; status: string; trace_id: string; attempts: number }
  >();
  const dlqItems: Array<
    {
      id: number;
      chirp_id: number;
      attempts: number;
      last_error: string;
      payload: unknown;
    }
  > = [];
  const streamEvents: Array<{ seq: number; chirp: MockChirp }> = [];
  const sseWatchers = new Set<
    {
      token: string;
      push: (seq: number, c: MockChirp) => void;
      close: () => void;
    }
  >();
  const detailCache = new Map<string, MockChirp>();
  let page1Cache: MockChirp[] | null = null;
  const wfStore = new Map<
    string,
    { id: string; state: string; steps: string[]; chirp_id: number }
  >();

  const toDto = (c: MockChirp) => {
    const base: Record<string, unknown> = {
      id: c.id,
      text: c.text,
      author_id: c.author_id,
      created_at: c.created_at,
      updated_at: c.updated_at,
      author: c.author,
    };
    if (v2Migrated) {
      base.tags = c.tags ?? null;
    }
    return base;
  };

  const authOf = (
    req: Request,
  ):
    | { role: "reader" | "writer" | "admin"; principal: string; token: string }
    | null => {
    const hdr = req.headers.get("authorization") ?? "";
    if (!hdr.startsWith("Bearer ")) return null;
    const tok = hdr.slice(7).trim();
    if (!tok || revoked.has(tok)) return null;
    if (tok === "tok-reader") {
      return { role: "reader", principal: "usr-reader", token: tok };
    }
    if (tok === "tok-writer") {
      return { role: "writer", principal: "usr-writer-1", token: tok };
    }
    if (tok === "tok-writer-2") {
      return { role: "writer", principal: "usr-writer-2", token: tok };
    }
    if (tok === "tok-admin") {
      return { role: "admin", principal: "usr-admin", token: tok };
    }
    return null;
  };

  const jsonRes = (
    body: unknown,
    status = 200,
    extra: Record<string, string> = {},
  ) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...extra },
    });

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
    try {
      v2Migrated = await Deno.stat(flagFile).then(() => true).catch(() =>
        false
      );
    } catch {
      // ignore
    }
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "GET" && path === "/up") {
      return jsonRes({ ok: true });
    }

    if (req.method === "GET" && path === "/api/openapi.json") {
      return jsonRes({
        openapi: "3.1.0",
        info: { title: "Enterprise Chirper", version: "1.0.0" },
        paths: {
          "/api/v1/chirps": {},
          "/api/v1/chirps/{id}": {},
          "/api/v1/feed": {},
          "/api/v1/feed/chirps": {},
          "/api/v1/workflows/publish": {},
          "/api/v1/admin/dlq": {},
        },
        components: {
          schemas: {
            ChirpDTO: { type: "object" },
            ErrorEnvelope: { type: "object" },
          },
        },
      });
    }

    if (req.method === "GET" && path === "/api/v1/stream/chirps") {
      const auth = authOf(req);
      if (!auth) {
        return jsonRes({ code: "UNAUTHORIZED", message: "unauthorized" }, 401);
      }

      const afterParam = req.headers.get("last-event-id") ??
        url.searchParams.get("after") ?? "";
      const afterSeq = afterParam
        ? Number(afterParam)
        : Number.POSITIVE_INFINITY;

      let watcherRef:
        | {
          token: string;
          push: (seq: number, c: MockChirp) => void;
          close: () => void;
        }
        | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          const send = (seq: number, c: MockChirp) => {
            try {
              controller.enqueue(
                enc.encode(
                  `id: ${seq}\nevent: chirp.created\ndata: ${
                    JSON.stringify(toDto(c))
                  }\n\n`,
                ),
              );
            } catch {
              if (watcherRef) sseWatchers.delete(watcherRef);
            }
          };
          if (Number.isFinite(afterSeq)) {
            for (const ev of streamEvents) {
              if (ev.seq > afterSeq) send(ev.seq, ev.chirp);
            }
          }
          watcherRef = {
            token: auth.token,
            push: send,
            close: () => {
              if (watcherRef) sseWatchers.delete(watcherRef);
              try {
                controller.close();
              } catch {
                // ignore
              }
            },
          };
          sseWatchers.add(watcherRef);
        },
        cancel() {
          if (watcherRef) sseWatchers.delete(watcherRef);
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

    if (
      req.method === "GET" &&
      (path === "/api/v1/chirps" || path === "/api/v1/feed")
    ) {
      const isBff = path === "/api/v1/feed";
      const extra: Record<string, string> = isBff
        ? { "X-Served-By": "feed-bff" }
        : {};
      const published = Array.from(chirps.values())
        .filter((c) => c.status === "published")
        .sort((a, b) => b.id - a.id);
      const slice = published.slice(0, 20);
      if (!isBff) {
        if (page1Cache) {
          extra["X-Cache"] = "HIT";
          return jsonRes(
            {
              items: page1Cache.map(toDto),
              count: published.length,
              page: 1,
              next: null,
              previous: null,
            },
            200,
            extra,
          );
        }
        page1Cache = slice;
        extra["X-Cache"] = "MISS";
      }
      return jsonRes(
        {
          items: slice.map(toDto),
          count: published.length,
          page: Number(url.searchParams.get("page") ?? "1"),
          next: null,
          previous: null,
          ...(isBff ? { source: "bff" } : {}),
        },
        200,
        extra,
      );
    }

    const chirpMatch = path.match(/^\/api\/v1\/chirps\/([^/]+)$/);
    if (chirpMatch && req.method === "GET") {
      const idNum = Number(chirpMatch[1]);
      if (!Number.isInteger(idNum)) {
        return jsonRes({ code: "BAD_ID", message: "invalid id" }, 400);
      }
      const gen = detailGen.get(idNum) ?? 0;
      const cacheKey = `${idNum}:v${gen}`;
      const cached = detailCache.get(cacheKey);
      if (cached && cached.status === "published") {
        return jsonRes(toDto(cached), 200, { "X-Cache": "HIT" });
      }
      const c = chirps.get(idNum);
      if (!c || c.status !== "published") {
        return jsonRes({ code: "NOT_FOUND", message: "not found" }, 404);
      }
      detailCache.set(cacheKey, { ...c, author: { ...c.author } });
      return jsonRes(toDto(c), 200, { "X-Cache": "MISS" });
    }

    if (chirpMatch && req.method === "PATCH") {
      const auth = authOf(req);
      if (!auth) {
        return jsonRes({ code: "UNAUTHORIZED", message: "unauthorized" }, 401);
      }
      if (auth.role === "reader") {
        return jsonRes({ code: "FORBIDDEN", message: "forbidden" }, 403);
      }
      const idNum = Number(chirpMatch[1]);
      const c = chirps.get(idNum);
      if (!c) return jsonRes({ code: "NOT_FOUND", message: "not found" }, 404);
      const body = await req.json();
      c.text = String(body.text);
      c.updated_at = new Date().toISOString();
      detailGen.set(idNum, (detailGen.get(idNum) ?? 0) + 1);
      page1Cache = null;
      return jsonRes(toDto(c), 200);
    }

    if (
      req.method === "POST" &&
      (path === "/api/v1/chirps" || path === "/api/v1/feed/chirps")
    ) {
      const isBff = path === "/api/v1/feed/chirps";
      const extra: Record<string, string> = isBff
        ? { "X-Served-By": "feed-bff" }
        : {};
      const auth = authOf(req);
      if (!auth) {
        return jsonRes(
          { code: "UNAUTHORIZED", message: "unauthorized" },
          401,
          extra,
        );
      }
      if (auth.role === "reader") {
        return jsonRes({ code: "FORBIDDEN", message: "forbidden" }, 403, extra);
      }

      let body: Record<string, unknown>;
      try {
        body = await req.json();
      } catch {
        return jsonRes(
          { code: "VALIDATION_ERROR", message: "bad json" },
          422,
          extra,
        );
      }
      if (typeof body.text !== "string") {
        return jsonRes(
          { code: "VALIDATION_ERROR", message: "text must be string" },
          422,
          extra,
        );
      }
      const trimmed = body.text.trim();
      const authorId = body.authorId === undefined ? 1 : Number(body.authorId);
      if (
        trimmed.length < 1 || trimmed.length > 280 ||
        !Number.isInteger(authorId) || authorId < 1 || authorId > 10
      ) {
        return jsonRes(
          { code: "VALIDATION_ERROR", message: "invalid chirp" },
          422,
          extra,
        );
      }

      const idemKey = req.headers.get("idempotency-key");
      const hash = JSON.stringify({
        text: trimmed,
        authorId,
        poisonJob: Boolean(body.poisonJob),
        tags: body.tags ?? null,
      });
      if (idemKey) {
        const existing = idemStore.get(`${auth.principal}:${idemKey}`);
        if (existing) {
          if (existing.payloadHash !== hash) {
            return jsonRes(
              { code: "IDEMPOTENCY_CONFLICT", message: "conflict" },
              409,
              extra,
            );
          }
          return jsonRes(toDto(chirps.get(existing.chirpId)!), 200, extra);
        }
      }

      const nowMs = Date.now();
      const recent = (quotaTimestamps.get(auth.principal) ?? []).filter((ts) =>
        nowMs - ts < quotaWindowMs
      );
      if (recent.length >= 10) {
        quotaTimestamps.set(auth.principal, recent);
        return jsonRes({ code: "RATE_LIMITED", message: "rate limited" }, 429, {
          ...extra,
          "Retry-After": "1",
        });
      }
      recent.push(nowMs);
      quotaTimestamps.set(auth.principal, recent);

      const id = nextId++;
      const now = new Date().toISOString();
      const chirp: MockChirp = {
        id,
        text: trimmed,
        author_id: authorId,
        created_at: now,
        updated_at: now,
        status: "published",
        tags: typeof body.tags === "string" ? body.tags : null,
        author: { id: authorId, username: `author${authorId}` },
      };
      chirps.set(id, chirp);
      page1Cache = null;
      if (idemKey) {
        idemStore.set(`${auth.principal}:${idemKey}`, {
          payloadHash: hash,
          chirpId: id,
        });
      }

      const tp = req.headers.get("traceparent") ?? "";
      const traceId = tp.split("-")[1] || "0".repeat(32);

      if (body.poisonJob) {
        dlqItems.push({
          id: dlqItems.length + 1,
          chirp_id: id,
          attempts: 3,
          last_error: "simulated poison error",
          payload: body,
        });
      } else {
        auditStore.set(id, {
          chirp_id: id,
          status: "processed",
          trace_id: traceId,
          attempts: 1,
        });
        if (tp.length > 0) {
          const line = JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [{
                    key: "service.name",
                    value: { stringValue: "feed-bff" },
                  }],
                },
                scopeSpans: [{
                  spans: [{
                    traceId,
                    spanId: "1111111111111111",
                    name: "bff-post",
                  }],
                }],
              },
              {
                resource: {
                  attributes: [{
                    key: "service.name",
                    value: { stringValue: "chirps-service" },
                  }],
                },
                scopeSpans: [{
                  spans: [
                    {
                      traceId,
                      spanId: "2222222222222222",
                      name: "chirps-post",
                    },
                    {
                      traceId,
                      spanId: "3333333333333333",
                      name: "outbox-worker",
                    },
                  ],
                }],
              },
            ],
          });
          await Deno.writeTextFile(tracesPath, line + "\n", { append: true });
        }
      }

      const seq = nextSeq++;
      streamEvents.push({ seq, chirp });
      for (const w of sseWatchers) {
        w.push(seq, chirp);
      }

      return jsonRes(toDto(chirp), 201, extra);
    }

    if (req.method === "POST" && path === "/api/v1/workflows/publish") {
      const auth = authOf(req);
      if (!auth) {
        return jsonRes({ code: "UNAUTHORIZED", message: "unauthorized" }, 401);
      }
      if (auth.role === "reader") {
        return jsonRes({ code: "FORBIDDEN", message: "forbidden" }, 403);
      }
      const body = await req.json();
      const id = nextId++;
      const now = new Date().toISOString();
      const c: MockChirp = {
        id,
        text: String(body.text),
        author_id: Number(body.authorId ?? 1),
        created_at: now,
        updated_at: now,
        status: body.failAtStep ? "compensated" : "published",
        author: { id: 1, username: "author1" },
      };
      chirps.set(id, c);
      page1Cache = null;
      const runId = `wf-${id}`;
      const wf = {
        id: runId,
        state: body.failAtStep ? "compensated" : "completed",
        steps: body.failAtStep
          ? ["reserve_draft", "publish_index", "cancel_draft"]
          : ["reserve_draft", "publish_index", "notify_audit"],
        chirp_id: id,
      };
      wfStore.set(runId, wf);
      return jsonRes(wf, 200);
    }

    const wfMatch = path.match(/^\/api\/v1\/workflows\/([^/]+)$/);
    if (wfMatch && req.method === "GET") {
      const wf = wfStore.get(wfMatch[1]);
      return wf ? jsonRes(wf) : jsonRes({ code: "NOT_FOUND" }, 404);
    }

    if (path.startsWith("/api/v1/admin/")) {
      const auth = authOf(req);
      if (!auth) {
        return jsonRes({ code: "UNAUTHORIZED", message: "unauthorized" }, 401);
      }
      if (auth.role !== "admin") {
        return jsonRes({ code: "FORBIDDEN", message: "forbidden" }, 403);
      }
      if (req.method === "GET" && path === "/api/v1/admin/dlq") {
        return jsonRes({ items: dlqItems });
      }
      const auditMatch = path.match(/^\/api\/v1\/admin\/audit\/(\d+)$/);
      if (auditMatch && req.method === "GET") {
        const rec = auditStore.get(Number(auditMatch[1]));
        return rec ? jsonRes(rec) : jsonRes({ code: "NOT_FOUND" }, 404);
      }
      if (req.method === "POST" && path === "/api/v1/admin/tokens/revoke") {
        const body = await req.json();
        const tok = String(body.token);
        revoked.add(tok);
        for (const w of Array.from(sseWatchers)) {
          if (w.token === tok) w.close();
        }
        return jsonRes({ ok: true });
      }
    }

    return jsonRes({ code: "NOT_FOUND" }, 404);
  });

  const addr = server.addr as Deno.NetAddr;
  try {
    const suitePath = new URL("./suite.ts", import.meta.url).pathname;
    const out = await new Deno.Command("deno", {
      args: [
        "run",
        "--allow-all",
        suitePath,
        "--base-url",
        `http://127.0.0.1:${addr.port}`,
        "--traces-path",
        tracesPath,
        "--kill-replica-cmd",
        "true",
        "--restart-replica-cmd",
        "true",
        "--migrate-v2-cmd",
        `sleep 0.15 && touch ${JSON.stringify(flagFile)}`,
        "--quota-max",
        "10",
        "--quota-window",
        "1",
        "--out",
        outReportPath,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    const stdout = new TextDecoder().decode(out.stdout);
    assertEquals(
      out.code,
      0,
      `suite.ts failed:\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
    const report = JSON.parse(await Deno.readTextFile(outReportPath)) as {
      passedCount: number;
      totalCount: number;
      allPassed: boolean;
    };
    assertEquals(report.allPassed, true);
    assertEquals(report.passedCount, 11);
    assertEquals(report.totalCount, 11);
  } finally {
    await server.shutdown();
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});
