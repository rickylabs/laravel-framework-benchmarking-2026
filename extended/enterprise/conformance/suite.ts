import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";

interface CheckResult {
  id: number;
  name: string;
  passed: boolean;
  durationMs: number;
  metrics: Record<string, unknown>;
  error?: string;
}

interface ConformanceReport {
  baseUrl: string;
  startedAt: string;
  finishedAt: string;
  passedCount: number;
  totalCount: number;
  allPassed: boolean;
  checks: CheckResult[];
}

interface HttpResp<T = unknown> {
  status: number;
  headers: Headers;
  text: string;
  json: T | null;
}

interface ChirpDTO {
  id: number;
  text: string;
  author_id: number;
  created_at: string;
  updated_at: string;
  tags?: string | null;
  author?: { id: number; username: string };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(msg);
  }
}

async function httpReq<T = unknown>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
    timeoutMs?: number;
  } = {},
): Promise<HttpResp<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) {
    headers["Authorization"] = `Bearer ${opts.token}`;
  }
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    if (!headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: T | null = null;
    try {
      json = text.length > 0 ? (JSON.parse(text) as T) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

async function runShell(
  cmd: string,
  envExtra: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await new Deno.Command("sh", {
    args: ["-c", cmd],
    env: { ...Deno.env.toObject(), ...envExtra },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return {
    code: out.code,
    stdout: dec.decode(out.stdout),
    stderr: dec.decode(out.stderr),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function normalizeTraceId(raw: string): string {
  const s = raw.trim();
  if (/^[0-9a-fA-F]{32}$/.test(s)) {
    return s.toLowerCase();
  }
  try {
    const bin = atob(s);
    if (bin.length === 16) {
      let hex = "";
      for (let i = 0; i < bin.length; i++) {
        hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
      }
      return hex;
    }
  } catch {
    // ignore non-base64
  }
  return s.toLowerCase();
}

function validateChirpDto(c: ChirpDTO | undefined | null, label: string): void {
  assert(c && typeof c === "object", `${label}: missing ChirpDTO object`);
  assert(
    typeof c.id === "number" && Number.isFinite(c.id),
    `${label}: invalid id`,
  );
  assert(
    typeof c.text === "string" && c.text.length > 0,
    `${label}: invalid text`,
  );
  assert(typeof c.author_id === "number", `${label}: invalid author_id`);
  assert(
    typeof c.created_at === "string" && c.created_at.length > 0,
    `${label}: invalid created_at`,
  );
  assert(
    typeof c.updated_at === "string" && c.updated_at.length > 0,
    `${label}: invalid updated_at`,
  );
  assert(
    c.author && typeof c.author.id === "number" &&
      typeof c.author.username === "string",
    `${label}: invalid nested author object`,
  );
}

interface SseEvent {
  id: string;
  event: string;
  data: string;
}

class SseReader {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #decoder = new TextDecoder();
  #buf = "";
  #ctrl: AbortController;
  readonly status: number;
  readonly closedPromise: Promise<void>;

  constructor(
    status: number,
    body: ReadableStream<Uint8Array>,
    ctrl: AbortController,
  ) {
    this.status = status;
    this.#reader = body.getReader();
    this.#ctrl = ctrl;
    this.closedPromise = this.#watchClose();
  }

  #pending: SseEvent[] = [];
  #waiters: Array<
    { resolve: (ev: SseEvent | null) => void; reject: (err: unknown) => void }
  > = [];
  #done = false;
  #error: unknown = null;

  async #watchClose(): Promise<void> {
    try {
      while (true) {
        const { value, done } = await this.#reader.read();
        if (done) {
          this.#done = true;
          this.#flushLineRemainder();
          this.#drainWaiters(null);
          return;
        }
        this.#buf += this.#decoder.decode(value, { stream: true }).replace(
          /\r\n/g,
          "\n",
        );
        this.#parseFrames();
      }
    } catch (err) {
      this.#done = true;
      this.#error = err;
      this.#drainWaiters(null);
    }
  }

  #flushLineRemainder(): void {
    if (this.#buf.trim().length > 0) {
      this.#buf += "\n\n";
      this.#parseFrames();
    }
  }

  #parseFrames(): void {
    while (true) {
      const idx = this.#buf.indexOf("\n\n");
      if (idx === -1) break;
      const frame = this.#buf.slice(0, idx);
      this.#buf = this.#buf.slice(idx + 2);
      let id = "";
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith(":") || line.length === 0) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let val = colon === -1 ? "" : line.slice(colon + 1);
        if (val.startsWith(" ")) val = val.slice(1);
        if (field === "id") id = val;
        else if (field === "event") event = val;
        else if (field === "data") dataLines.push(val);
      }
      if (dataLines.length > 0 || id.length > 0) {
        const ev: SseEvent = { id, event, data: dataLines.join("\n") };
        const w = this.#waiters.shift();
        if (w) w.resolve(ev);
        else this.#pending.push(ev);
      }
    }
  }

  #drainWaiters(val: SseEvent | null): void {
    while (this.#waiters.length > 0) {
      const w = this.#waiters.shift()!;
      w.resolve(val);
    }
  }

  async nextEvent(timeoutMs = 10_000): Promise<SseEvent | null> {
    if (this.#pending.length > 0) {
      return this.#pending.shift()!;
    }
    if (this.#done) {
      return null;
    }
    return await new Promise<SseEvent | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#waiters.findIndex((x) =>
          x.resolve === wrappedResolve
        );
        if (idx >= 0) this.#waiters.splice(idx, 1);
        reject(
          new Error(`Timed out after ${timeoutMs}ms waiting for SSE event`),
        );
      }, timeoutMs);
      const wrappedResolve = (ev: SseEvent | null) => {
        clearTimeout(timer);
        resolve(ev);
      };
      this.#waiters.push({ resolve: wrappedResolve, reject });
    });
  }

  async waitForClose(timeoutMs = 2500): Promise<number> {
    const start = performance.now();
    const res = await Promise.race([
      this.closedPromise.then(() => "closed" as const),
      sleep(timeoutMs).then(() => "timeout" as const),
    ]);
    if (res === "timeout") {
      throw new Error(
        `SSE stream did not close within ${timeoutMs}ms (err=${
          String(this.#error)
        })`,
      );
    }
    return Math.round(performance.now() - start);
  }

  close(): void {
    try {
      this.#ctrl.abort();
    } catch {
      // ignore
    }
  }
}

async function openSse(
  baseUrl: string,
  path: string,
  token: string,
  lastEventId?: string,
): Promise<SseReader> {
  const ctrl = new AbortController();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "text/event-stream",
  };
  if (lastEventId !== undefined) {
    headers["Last-Event-ID"] = lastEventId;
  }
  const res = await fetch(`${baseUrl}${path}`, {
    headers,
    signal: ctrl.signal,
  });
  if (res.status !== 200 || !res.body) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Expected SSE 200 on ${path}, got ${res.status}: ${txt}`);
  }
  return new SseReader(res.status, res.body, ctrl);
}

async function runCheck(
  id: number,
  name: string,
  fn: () => Promise<Record<string, unknown>>,
): Promise<CheckResult> {
  const t0 = performance.now();
  try {
    const metrics = await fn();
    return {
      id,
      name,
      passed: true,
      durationMs: Math.round(performance.now() - t0),
      metrics,
    };
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Math.round(performance.now() - t0),
      metrics: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main() {
  const args = parseArgs(Deno.args, {
    string: [
      "base-url",
      "traces-path",
      "otel-container",
      "docker-host",
      "kill-replica-cmd",
      "restart-replica-cmd",
      "migrate-v2-cmd",
      "reader-token",
      "writer-token",
      "writer2-token",
      "admin-token",
      "quota-max",
      "out",
    ],
  });

  const baseUrlRaw = args["base-url"];
  if (!baseUrlRaw) {
    console.error("Missing required --base-url");
    Deno.exit(2);
  }
  const baseUrl = String(baseUrlRaw).replace(/\/+$/, "");
  const readerToken = String(args["reader-token"] ?? "tok-reader");
  const writerToken = String(args["writer-token"] ?? "tok-writer");
  const writer2Token = String(args["writer2-token"] ?? "tok-writer-2");
  const adminToken = String(args["admin-token"] ?? "tok-admin");
  const quotaMax = Math.max(1, Number(args["quota-max"] ?? "10"));
  const tracesPath = args["traces-path"] ? String(args["traces-path"]) : "";
  const otelContainer = args["otel-container"]
    ? String(args["otel-container"])
    : "";
  const dockerHost = String(
    args["docker-host"] ?? Deno.env.get("DOCKER_HOST") ??
      "tcp://framework-bench-dind:2375",
  );
  const killReplicaCmd = args["kill-replica-cmd"]
    ? String(args["kill-replica-cmd"])
    : "";
  const restartReplicaCmd = args["restart-replica-cmd"]
    ? String(args["restart-replica-cmd"])
    : "";
  const migrateV2Cmd = args["migrate-v2-cmd"]
    ? String(args["migrate-v2-cmd"])
    : "";
  const outPath = args["out"] ? String(args["out"]) : "";

  const startedAt = new Date().toISOString();
  const checks: CheckResult[] = [];
  let check2CreatedId = 0;
  let baselineCount = 0;
  const runSuffix = randomHex(4);

  // 1. Auth + RBAC Across HTTP & Service-to-Service Calls
  checks.push(
    await runCheck(1, "auth_rbac", async () => {
      const up = await httpReq(baseUrl, "/up");
      assert(up.status === 200, `/up expected 200, got ${up.status}`);

      const list = await httpReq<{ items: ChirpDTO[]; count: number }>(
        baseUrl,
        "/api/v1/chirps?page=1",
      );
      assert(
        list.status === 200,
        `GET /api/v1/chirps expected 200, got ${list.status}`,
      );
      assert(
        list.json && Array.isArray(list.json.items),
        "GET /api/v1/chirps missing items[]",
      );
      assert(
        typeof list.json.count === "number" && list.json.count >= 200,
        `Expected seed count >= 200, got ${list.json.count}`,
      );
      baselineCount = list.json.count;
      validateChirpDto(list.json.items[0], "seed chirp[0]");

      const readerFeed = await httpReq(baseUrl, "/api/v1/feed?page=1", {
        token: readerToken,
      });
      assert(
        readerFeed.status === 200,
        `reader GET /api/v1/feed expected 200, got ${readerFeed.status}`,
      );

      const unauth1 = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/chirps",
        {
          method: "POST",
          body: { text: "no auth", authorId: 1 },
        },
      );
      assert(
        unauth1.status === 401 && unauth1.json?.code === "UNAUTHORIZED",
        `unauth POST /chirps got ${unauth1.status}`,
      );

      const badTok = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/chirps",
        {
          method: "POST",
          token: "tok-bad-unknown",
          body: { text: "bad auth", authorId: 1 },
        },
      );
      assert(
        badTok.status === 401 && badTok.json?.code === "UNAUTHORIZED",
        `bad token POST /chirps got ${badTok.status}`,
      );

      const unauthBff = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/feed/chirps",
        {
          method: "POST",
          body: { text: "no auth bff", authorId: 1 },
        },
      );
      assert(
        unauthBff.status === 401 && unauthBff.json?.code === "UNAUTHORIZED",
        `unauth POST /feed/chirps got ${unauthBff.status}`,
      );

      const unauthAdmin = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/admin/dlq",
      );
      assert(
        unauthAdmin.status === 401 && unauthAdmin.json?.code === "UNAUTHORIZED",
        `unauth GET /admin/dlq got ${unauthAdmin.status}`,
      );

      const readerDirect = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/chirps",
        {
          method: "POST",
          token: readerToken,
          body: { text: "reader write", authorId: 1 },
        },
      );
      assert(
        readerDirect.status === 403 && readerDirect.json?.code === "FORBIDDEN",
        `reader POST /chirps got ${readerDirect.status}`,
      );

      const readerBff = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/feed/chirps",
        {
          method: "POST",
          token: readerToken,
          body: { text: "reader bff write", authorId: 1 },
        },
      );
      assert(
        readerBff.status === 403 && readerBff.json?.code === "FORBIDDEN",
        `reader POST /feed/chirps got ${readerBff.status}`,
      );

      const readerPatch = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/chirps/1",
        {
          method: "PATCH",
          token: readerToken,
          body: { text: "reader patch" },
        },
      );
      assert(
        readerPatch.status === 403 && readerPatch.json?.code === "FORBIDDEN",
        `reader PATCH /chirps/1 got ${readerPatch.status}`,
      );

      const readerWf = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/workflows/publish",
        {
          method: "POST",
          token: readerToken,
          body: { text: "reader wf", authorId: 1 },
        },
      );
      assert(
        readerWf.status === 403 && readerWf.json?.code === "FORBIDDEN",
        `reader POST /workflows/publish got ${readerWf.status}`,
      );

      const readerAdmin = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/admin/dlq",
        { token: readerToken },
      );
      assert(
        readerAdmin.status === 403 && readerAdmin.json?.code === "FORBIDDEN",
        `reader GET /admin/dlq got ${readerAdmin.status}`,
      );

      const writerAdminDlq = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/admin/dlq",
        { token: writerToken },
      );
      assert(
        writerAdminDlq.status === 403 &&
          writerAdminDlq.json?.code === "FORBIDDEN",
        `writer GET /admin/dlq got ${writerAdminDlq.status}`,
      );

      const writerAdminAudit = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/admin/audit/1",
        { token: writerToken },
      );
      assert(
        writerAdminAudit.status === 403 &&
          writerAdminAudit.json?.code === "FORBIDDEN",
        `writer GET /admin/audit/1 got ${writerAdminAudit.status}`,
      );

      const writerRevoke = await httpReq<{ code?: string }>(
        baseUrl,
        "/api/v1/admin/tokens/revoke",
        {
          method: "POST",
          token: writerToken,
          body: { token: "tok-nobody" },
        },
      );
      assert(
        writerRevoke.status === 403 && writerRevoke.json?.code === "FORBIDDEN",
        `writer POST /admin/tokens/revoke got ${writerRevoke.status}`,
      );

      const adminDlq = await httpReq<{ items: unknown[] }>(
        baseUrl,
        "/api/v1/admin/dlq",
        { token: adminToken },
      );
      assert(
        adminDlq.status === 200 && Array.isArray(adminDlq.json?.items),
        `admin GET /admin/dlq got ${adminDlq.status}`,
      );

      return { seedCount: baselineCount, rbacAssertions: 14 };
    }),
  );

  // 2. Validated Writes, Typed Error Envelope & Idempotency Key
  checks.push(
    await runCheck(2, "validation_idempotency", async () => {
      const v1 = await httpReq<{ code?: string; message?: string }>(
        baseUrl,
        "/api/v1/chirps",
        {
          method: "POST",
          token: adminToken,
          headers: { "Idempotency-Key": `val-empty-${runSuffix}` },
          body: { text: "   ", authorId: 1 },
        },
      );
      assert(
        (v1.status === 422 || v1.status === 400) &&
          v1.json?.code === "VALIDATION_ERROR" &&
          typeof v1.json?.message === "string",
        `Expected 422 VALIDATION_ERROR for blank text, got ${v1.status}: ${v1.text}`,
      );

      const v2 = await httpReq<{ code?: string }>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        headers: { "Idempotency-Key": `val-long-${runSuffix}` },
        body: { text: "x".repeat(281), authorId: 1 },
      });
      assert(
        (v2.status === 422 || v2.status === 400) &&
          v2.json?.code === "VALIDATION_ERROR",
        `Expected 422 VALIDATION_ERROR for 281 chars, got ${v2.status}: ${v2.text}`,
      );

      const v3 = await httpReq<{ code?: string }>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        headers: { "Idempotency-Key": `val-author-${runSuffix}` },
        body: { text: "invalid author", authorId: 999999 },
      });
      assert(
        (v3.status === 422 || v3.status === 400) &&
          v3.json?.code === "VALIDATION_ERROR",
        `Expected 422 VALIDATION_ERROR for bad authorId, got ${v3.status}: ${v3.text}`,
      );

      const beforeList = await httpReq<{ count: number }>(
        baseUrl,
        "/api/v1/chirps?page=1",
      );
      const beforeCount = beforeList.json?.count ?? baselineCount;

      const idemKey = `idem-${runSuffix}`;
      const payload = {
        text: `Idempotent enterprise chirp ${runSuffix}`,
        authorId: 1,
      };
      const first = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        headers: { "Idempotency-Key": idemKey },
        body: payload,
      });
      assert(
        first.status === 201 && first.json,
        `Expected 201 on first idempotent write, got ${first.status}: ${first.text}`,
      );
      validateChirpDto(first.json, "idempotent first write");
      check2CreatedId = first.json.id;

      const replay = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        headers: { "Idempotency-Key": idemKey },
        body: payload,
      });
      assert(
        (replay.status === 200 || replay.status === 201) &&
          replay.json?.id === first.json.id,
        `Idempotent replay expected same id=${first.json.id}, got ${replay.status}: ${replay.text}`,
      );

      const afterList = await httpReq<{ count: number }>(
        baseUrl,
        "/api/v1/chirps?page=1",
      );
      assert(
        afterList.json && afterList.json.count === beforeCount + 1,
        `Expected count ${
          beforeCount + 1
        } after replay, got ${afterList.json?.count}`,
      );

      const conflict = await httpReq<{ code?: string; message?: string }>(
        baseUrl,
        "/api/v1/chirps",
        {
          method: "POST",
          token: adminToken,
          headers: { "Idempotency-Key": idemKey },
          body: { text: `Conflicting payload ${runSuffix}`, authorId: 1 },
        },
      );
      assert(
        conflict.status === 409 &&
          conflict.json?.code === "IDEMPOTENCY_CONFLICT",
        `Expected 409 IDEMPOTENCY_CONFLICT, got ${conflict.status}: ${conflict.text}`,
      );

      return {
        createdId: check2CreatedId,
        validationStatuses: [v1.status, v2.status, v3.status],
        conflictStatus: conflict.status,
      };
    }),
  );

  // 3. Distributed 2-Replica Rolling Quota (429 + Retry-After)
  checks.push(
    await runCheck(3, "distributed_quota", async () => {
      const total = quotaMax * 2;
      const responses = await Promise.all(
        Array.from(
          { length: total },
          (_, idx) =>
            httpReq<{ id?: number; code?: string }>(baseUrl, "/api/v1/chirps", {
              method: "POST",
              token: writerToken,
              headers: { "Idempotency-Key": `quota-${runSuffix}-${idx}` },
              body: {
                text: `Quota race ${runSuffix} #${idx}`,
                authorId: 1 + (idx % 10),
              },
            }),
        ),
      );

      let createdCount = 0;
      let limitedCount = 0;
      const unexpectedStatuses: number[] = [];
      const retryAfterValues: number[] = [];

      for (const r of responses) {
        if (r.status === 201) {
          createdCount++;
        } else if (r.status === 429) {
          limitedCount++;
          assert(
            r.json?.code === "RATE_LIMITED",
            `Expected 429 code=RATE_LIMITED, got ${r.text}`,
          );
          const raRaw = r.headers.get("retry-after");
          const ra = Number(raRaw);
          assert(
            raRaw !== null && Number.isInteger(ra) && ra >= 1,
            `Expected Retry-After integer >= 1, got ${raRaw}`,
          );
          retryAfterValues.push(ra);
        } else {
          unexpectedStatuses.push(r.status);
        }
      }

      assert(
        unexpectedStatuses.length === 0,
        `Unexpected quota burst statuses: ${unexpectedStatuses.join(",")}`,
      );
      assert(
        createdCount === quotaMax,
        `Expected exact ${quotaMax} created (201), got ${createdCount}`,
      );
      assert(
        limitedCount === quotaMax,
        `Expected exact ${quotaMax} limited (429), got ${limitedCount}`,
      );

      const w2a = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: writer2Token,
        headers: { "Idempotency-Key": `quota-w2-a-${runSuffix}` },
        body: { text: `Writer2 independent A ${runSuffix}`, authorId: 2 },
      });
      const w2b = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: writer2Token,
        headers: { "Idempotency-Key": `quota-w2-b-${runSuffix}` },
        body: { text: `Writer2 independent B ${runSuffix}`, authorId: 2 },
      });
      assert(
        w2a.status === 201 && w2b.status === 201,
        `WRITER2_TOKEN should succeed independently, got ${w2a.status}, ${w2b.status}`,
      );

      return {
        quotaMax,
        burstTotal: total,
        createdCount,
        limitedCount,
        minRetryAfter: Math.min(...retryAfterValues),
        maxRetryAfter: Math.max(...retryAfterValues),
        writer2Succeeded: 2,
      };
    }),
  );

  // 4. Transactional Outbox -> Durable Queue + kill -9 Chaos + Poison DLQ
  checks.push(
    await runCheck(4, "outbox_chaos_dlq", async () => {
      assert(
        killReplicaCmd.length > 0 && restartReplicaCmd.length > 0,
        "--kill-replica-cmd and --restart-replica-cmd are required",
      );

      const acceptedIds: number[] = [];
      for (let i = 0; i < 2; i++) {
        const res = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
          method: "POST",
          token: writer2Token,
          headers: { "Idempotency-Key": `chaos-pre-${runSuffix}-${i}` },
          body: { text: `Chaos pre-kill ${runSuffix} #${i}`, authorId: 1 + i },
        });
        assert(
          res.status === 201 && res.json?.id,
          `Pre-kill write #${i} failed: ${res.status} ${res.text}`,
        );
        acceptedIds.push(res.json.id);
      }

      const killRes = await runShell(killReplicaCmd, {
        DOCKER_HOST: dockerHost,
      });
      assert(
        killRes.code === 0,
        `kill-replica-cmd failed (${killRes.code}): ${killRes.stderr}`,
      );

      // Write while replica is killed (if Nginx first hits the dead peer, allow 1 retry onto survivor).
      let duringAccepted = false;
      for (let attempt = 0; attempt < 3 && !duringAccepted; attempt++) {
        const during = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
          method: "POST",
          token: writer2Token,
          headers: { "Idempotency-Key": `chaos-during-${runSuffix}` },
          body: { text: `Chaos during-kill ${runSuffix}`, authorId: 3 },
        });
        if (during.status === 201 && during.json?.id) {
          acceptedIds.push(during.json.id);
          duringAccepted = true;
        } else {
          await sleep(250);
        }
      }
      assert(
        duringAccepted,
        "Failed to accept write on surviving replica after replica kill -9",
      );

      const restartRes = await runShell(restartReplicaCmd, {
        DOCKER_HOST: dockerHost,
      });
      assert(
        restartRes.code === 0,
        `restart-replica-cmd failed (${restartRes.code}): ${restartRes.stderr}`,
      );

      // Wait briefly until health passes across restarts
      let upOk = false;
      for (let i = 0; i < 40; i++) {
        const u = await httpReq(baseUrl, "/up");
        if (u.status === 200) {
          upOk = true;
          break;
        }
        await sleep(250);
      }
      assert(upOk, "/up did not recover after replica restart");

      const poisonRes = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: writer2Token,
        headers: { "Idempotency-Key": `chaos-poison-${runSuffix}` },
        body: {
          text: `Poison DLQ chirp ${runSuffix}`,
          authorId: 4,
          poisonJob: true,
        },
      });
      assert(
        poisonRes.status === 201 && poisonRes.json?.id,
        `Poison job write failed: ${poisonRes.status} ${poisonRes.text}`,
      );
      const poisonChirpId = poisonRes.json.id;

      // Verify all accepted normal chirps land in audit_log cleanly once
      const deadline = Date.now() + 25_000;
      const audited = new Map<
        number,
        { status: string; attempts: number; trace_id: string }
      >();
      while (Date.now() < deadline && audited.size < acceptedIds.length) {
        for (const id of acceptedIds) {
          if (audited.has(id)) continue;
          const a = await httpReq<
            {
              chirp_id: number;
              status: string;
              trace_id: string;
              attempts: number;
            }
          >(
            baseUrl,
            `/api/v1/admin/audit/${id}`,
            { token: adminToken },
          );
          if (a.status === 200 && a.json && a.json.status === "processed") {
            assert(
              a.json.attempts >= 1,
              `audit attempts expected >= 1 for ${id}, got ${a.json.attempts}`,
            );
            audited.set(id, {
              status: a.json.status,
              attempts: a.json.attempts,
              trace_id: a.json.trace_id,
            });
          }
        }
        if (audited.size < acceptedIds.length) {
          await sleep(300);
        }
      }
      const lostIds = acceptedIds.filter((id) => !audited.has(id));
      assert(
        lostIds.length === 0,
        `Lost outbox audit records after kill -9 chaos: ${lostIds.join(",")}`,
      );

      // Verify poison job hits DLQ with attempts >= 3
      let dlqItem: {
        id: number;
        chirp_id: number;
        attempts: number;
        last_error: string;
      } | undefined;
      const dlqDeadline = Date.now() + 25_000;
      while (Date.now() < dlqDeadline) {
        const dlq = await httpReq<
          {
            items: Array<
              {
                id: number;
                chirp_id: number;
                attempts: number;
                last_error: string;
              }
            >;
          }
        >(
          baseUrl,
          "/api/v1/admin/dlq",
          { token: adminToken },
        );
        if (dlq.status === 200 && dlq.json?.items) {
          const hit = dlq.json.items.find((x) => x.chirp_id === poisonChirpId);
          if (hit && hit.attempts >= 3) {
            dlqItem = hit;
            break;
          }
        }
        await sleep(350);
      }
      assert(
        dlqItem,
        `Poison job chirp_id=${poisonChirpId} did not appear in /api/v1/admin/dlq with attempts >= 3`,
      );
      assert(
        typeof dlqItem.last_error === "string" && dlqItem.last_error.length > 0,
        "DLQ item missing non-empty last_error",
      );

      return {
        acceptedCount: acceptedIds.length,
        auditedCount: audited.size,
        lostCount: lostIds.length,
        poisonChirpId,
        dlqAttempts: dlqItem.attempts,
      };
    }),
  );

  // 5. Authorized SSE Feed + Resume Last-Event-ID + Revocation <= 2.0s
  checks.push(
    await runCheck(5, "sse_resume_revoke", async () => {
      const unauthSse = await httpReq(baseUrl, "/api/v1/stream/chirps", {
        timeoutMs: 5000,
      });
      assert(
        unauthSse.status === 401,
        `Unauthenticated SSE expected 401, got ${unauthSse.status}`,
      );

      const sse1 = await openSse(baseUrl, "/api/v1/stream/chirps", readerToken);
      let anchorSeq = "";
      try {
        // Give stream subscription a tiny settle margin before emitting anchor event
        await sleep(150);
        const anchorPost = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
          method: "POST",
          token: adminToken,
          headers: { "Idempotency-Key": `sse-anchor-${runSuffix}` },
          body: { text: `SSE anchor ${runSuffix}`, authorId: 1 },
        });
        assert(
          anchorPost.status === 201 && anchorPost.json?.id,
          `Anchor post failed: ${anchorPost.status}`,
        );
        const anchorId = anchorPost.json.id;

        while (true) {
          const ev = await sse1.nextEvent(8000);
          assert(ev !== null, "SSE anchor stream closed unexpectedly");
          assert(
            ev.event === "chirp.created",
            `Expected event=chirp.created, got ${ev.event}`,
          );
          assert(ev.id.length > 0, "SSE event missing id:<seq>");
          const parsed = JSON.parse(ev.data) as ChirpDTO;
          if (parsed.id === anchorId) {
            anchorSeq = ev.id;
            break;
          }
        }
      } finally {
        sse1.close();
      }

      const missedIds: number[] = [];
      for (let i = 1; i <= 3; i++) {
        const res = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
          method: "POST",
          token: adminToken,
          headers: { "Idempotency-Key": `sse-miss-${runSuffix}-${i}` },
          body: { text: `SSE missed ${runSuffix} #${i}`, authorId: i },
        });
        assert(
          res.status === 201 && res.json?.id,
          `Missed chirp #${i} failed: ${res.status}`,
        );
        missedIds.push(res.json.id);
      }

      const sse2 = await openSse(
        baseUrl,
        "/api/v1/stream/chirps",
        readerToken,
        anchorSeq,
      );
      const receivedIds: number[] = [];
      let prevSeq = Number(anchorSeq);
      try {
        while (receivedIds.length < 3) {
          const ev = await sse2.nextEvent(8000);
          assert(
            ev !== null,
            `SSE resume stream closed early after ${receivedIds.length} events`,
          );
          assert(
            ev.event === "chirp.created",
            `Expected chirp.created on resume, got ${ev.event}`,
          );
          const seqNum = Number(ev.id);
          assert(
            Number.isInteger(seqNum) && seqNum > prevSeq,
            `Expected monotonic seq > ${prevSeq}, got ${ev.id}`,
          );
          prevSeq = seqNum;
          const dto = JSON.parse(ev.data) as ChirpDTO;
          if (missedIds.includes(dto.id)) {
            receivedIds.push(dto.id);
          }
        }
        assert(
          receivedIds.join(",") === missedIds.join(","),
          `Expected resumed events in exact order [${
            missedIds.join(",")
          }], got [${receivedIds.join(",")}]`,
        );

        const revokeRes = await httpReq(
          baseUrl,
          "/api/v1/admin/tokens/revoke",
          {
            method: "POST",
            token: adminToken,
            body: { token: readerToken },
          },
        );
        assert(
          revokeRes.status === 200 || revokeRes.status === 201 ||
            revokeRes.status === 204,
          `Token revoke failed: ${revokeRes.status} ${revokeRes.text}`,
        );

        const revocationCloseMs = await sse2.waitForClose(2000);

        const afterSse = await httpReq(baseUrl, "/api/v1/stream/chirps", {
          token: readerToken,
          timeoutMs: 5000,
        });
        assert(
          afterSse.status === 401,
          `Revoked token on SSE expected 401, got ${afterSse.status}`,
        );

        const afterPost = await httpReq(baseUrl, "/api/v1/chirps", {
          method: "POST",
          token: readerToken,
          body: { text: "revoked write", authorId: 1 },
        });
        assert(
          afterPost.status === 401,
          `Revoked token on POST expected 401, got ${afterPost.status}`,
        );

        return {
          anchorSeq,
          missedReceived: receivedIds.length,
          revocationCloseMs,
          postRevokeStreamStatus: afterSse.status,
          postRevokeWriteStatus: afterPost.status,
        };
      } finally {
        sse2.close();
      }
    }),
  );

  // 6. Multi-Step Compensating Workflow (Saga / Temporal)
  checks.push(
    await runCheck(6, "workflow_compensation", async () => {
      interface WfStatus {
        id: string;
        state: string;
        steps: string[];
        chirp_id?: number;
        chirpId?: number;
        chirp?: { id: number };
      }

      async function pollWf(
        wfId: string,
        initial: WfStatus,
      ): Promise<WfStatus> {
        let cur = initial;
        const deadline = Date.now() + 8000;
        while (
          cur.state !== "completed" && cur.state !== "compensated" &&
          Date.now() < deadline
        ) {
          await sleep(150);
          const p = await httpReq<WfStatus>(
            baseUrl,
            `/api/v1/workflows/${encodeURIComponent(wfId)}`,
            { token: adminToken },
          );
          if (p.status === 200 && p.json) {
            cur = p.json;
          }
        }
        return cur;
      }

      const happyText = `Workflow happy ${runSuffix}`;
      const happyStart = await httpReq<WfStatus>(
        baseUrl,
        "/api/v1/workflows/publish",
        {
          method: "POST",
          token: adminToken,
          body: { text: happyText, authorId: 1 },
        },
      );
      assert(
        (happyStart.status === 200 || happyStart.status === 201 ||
          happyStart.status === 202) && happyStart.json?.id,
        `Happy workflow failed to start: ${happyStart.status} ${happyStart.text}`,
      );
      const happyFinal = await pollWf(happyStart.json.id, happyStart.json);
      assert(
        happyFinal.state === "completed",
        `Happy workflow expected state=completed, got ${happyFinal.state}`,
      );
      assert(
        Array.isArray(happyFinal.steps) && happyFinal.steps.length >= 3,
        "Happy workflow missing steps[]",
      );

      const feedHappy = await httpReq<{ items: ChirpDTO[] }>(
        baseUrl,
        "/api/v1/feed?page=1",
      );
      assert(
        feedHappy.status === 200 &&
          feedHappy.json?.items.some((x) => x.text === happyText),
        `Happy workflow chirp '${happyText}' not visible on /api/v1/feed`,
      );

      const failText = `Workflow fail notify ${runSuffix}`;
      const failStart = await httpReq<WfStatus>(
        baseUrl,
        "/api/v1/workflows/publish",
        {
          method: "POST",
          token: adminToken,
          body: { text: failText, authorId: 1, failAtStep: "notify" },
        },
      );
      assert(
        (failStart.status === 200 || failStart.status === 201 ||
          failStart.status === 202) && failStart.json?.id,
        `Compensated workflow failed to start/return: ${failStart.status} ${failStart.text}`,
      );
      const failFinal = await pollWf(failStart.json.id, failStart.json);
      assert(
        failFinal.state === "compensated",
        `Compensated workflow expected state=compensated, got ${failFinal.state}`,
      );

      const rolledBackChirpId = failFinal.chirp_id ?? failFinal.chirpId ??
        failFinal.chirp?.id;
      if (typeof rolledBackChirpId === "number") {
        const checkDeleted = await httpReq(
          baseUrl,
          `/api/v1/chirps/${rolledBackChirpId}`,
        );
        assert(
          checkDeleted.status === 404,
          `Rolled-back draft /api/v1/chirps/${rolledBackChirpId} expected 404, got ${checkDeleted.status}`,
        );
      }

      const feedAfterFail = await httpReq<{ items: ChirpDTO[] }>(
        baseUrl,
        "/api/v1/feed?page=1",
      );
      assert(
        feedAfterFail.status === 200 &&
          !feedAfterFail.json?.items.some((x) => x.text === failText),
        `Compensated draft '${failText}' leaked onto /api/v1/feed`,
      );
      const chirpsAfterFail = await httpReq<{ items: ChirpDTO[] }>(
        baseUrl,
        "/api/v1/chirps?page=1",
      );
      assert(
        chirpsAfterFail.status === 200 &&
          !chirpsAfterFail.json?.items.some((x) => x.text === failText),
        `Compensated draft '${failText}' leaked onto /api/v1/chirps`,
      );

      return {
        happyState: happyFinal.state,
        happySteps: happyFinal.steps,
        compensatedState: failFinal.state,
        compensatedSteps: failFinal.steps,
        rolledBackChirpId: rolledBackChirpId ?? null,
      };
    }),
  );

  // 7. Two Services with S2S Call (feed-bff -> chirps-service)
  checks.push(
    await runCheck(7, "bff_s2s", async () => {
      const feed = await httpReq<{
        items: ChirpDTO[];
        count: number;
        page: number;
        next: string | null;
        previous: string | null;
        source: string;
      }>(baseUrl, "/api/v1/feed?page=1");
      assert(
        feed.status === 200 && feed.json,
        `GET /api/v1/feed expected 200, got ${feed.status}`,
      );
      const servedByGet = feed.headers.get("x-served-by");
      assert(
        servedByGet === "feed-bff",
        `Expected X-Served-By: feed-bff, got ${servedByGet}`,
      );
      assert(
        feed.json.source === "bff",
        `Expected source="bff", got ${feed.json.source}`,
      );
      assert(
        Array.isArray(feed.json.items) && feed.json.items.length > 0,
        "Expected non-empty BFF feed items",
      );
      assert(
        typeof feed.json.count === "number" && feed.json.count >= 200,
        `Expected BFF count >= 200, got ${feed.json.count}`,
      );
      assert(
        feed.json.page === 1,
        `Expected BFF page=1, got ${feed.json.page}`,
      );

      const postText = `BFF S2S chirp ${runSuffix}`;
      const post = await httpReq<ChirpDTO>(baseUrl, "/api/v1/feed/chirps", {
        method: "POST",
        token: writer2Token,
        headers: { "Idempotency-Key": `bff-s2s-${runSuffix}` },
        body: { text: postText, authorId: 2 },
      });
      assert(
        post.status === 201 && post.json,
        `POST /api/v1/feed/chirps expected 201, got ${post.status}: ${post.text}`,
      );
      const servedByPost = post.headers.get("x-served-by");
      assert(
        servedByPost === "feed-bff",
        `Expected POST X-Served-By: feed-bff, got ${servedByPost}`,
      );
      validateChirpDto(post.json, "BFF POST ChirpDTO");
      assert(
        post.json.text === postText && post.json.author_id === 2,
        "BFF POST response mismatch",
      );

      const direct = await httpReq<ChirpDTO>(
        baseUrl,
        `/api/v1/chirps/${post.json.id}`,
      );
      assert(
        direct.status === 200 && direct.json?.text === postText,
        `Direct chirps-service GET ${post.json.id} failed`,
      );

      return { bffCount: feed.json.count, createdViaBffId: post.json.id };
    }),
  );

  // 8. Read-Through Cache + Write Invalidation
  checks.push(
    await runCheck(8, "cache_invalidation", async () => {
      // Create a fresh chirp so detail cache is guaranteed cold (MISS on first read)
      let targetId = check2CreatedId;
      if (targetId <= 0) {
        const c = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
          method: "POST",
          token: adminToken,
          headers: { "Idempotency-Key": `cache-seed-${runSuffix}` },
          body: { text: `Cache target ${runSuffix}`, authorId: 1 },
        });
        assert(
          c.status === 201 && c.json?.id,
          "Failed to create cache check target chirp",
        );
        targetId = c.json.id;
      }

      const g1 = await httpReq<ChirpDTO>(baseUrl, `/api/v1/chirps/${targetId}`);
      assert(g1.status === 200, `Cache GET #1 failed: ${g1.status}`);
      assert(
        g1.headers.get("x-cache") === "MISS",
        `Expected X-Cache: MISS on cold GET, got ${g1.headers.get("x-cache")}`,
      );

      const g2 = await httpReq<ChirpDTO>(baseUrl, `/api/v1/chirps/${targetId}`);
      assert(g2.status === 200, `Cache GET #2 failed: ${g2.status}`);
      assert(
        g2.headers.get("x-cache") === "HIT",
        `Expected X-Cache: HIT on warm GET, got ${g2.headers.get("x-cache")}`,
      );

      // Also confirm /api/v1/chirps?page=1 cache works (HIT after previous reads, or MISS->HIT)
      await httpReq(baseUrl, "/api/v1/chirps?page=1");
      const pageWarm = await httpReq<{ items: ChirpDTO[] }>(
        baseUrl,
        "/api/v1/chirps?page=1",
      );
      assert(
        pageWarm.status === 200 && pageWarm.headers.get("x-cache") === "HIT",
        `Expected /api/v1/chirps?page=1 X-Cache: HIT, got ${
          pageWarm.headers.get("x-cache")
        }`,
      );

      const newText = `Cache invalidated ${runSuffix}-${Date.now()}`;
      const patch = await httpReq<ChirpDTO>(
        baseUrl,
        `/api/v1/chirps/${targetId}`,
        {
          method: "PATCH",
          token: adminToken,
          body: { text: newText },
        },
      );
      assert(
        patch.status === 200 && patch.json?.text === newText,
        `PATCH /api/v1/chirps/${targetId} failed: ${patch.status} ${patch.text}`,
      );

      const tPatch = performance.now();
      let cacheStalenessMs = 0;
      let fresh = false;
      let postPatchCacheHeader = "";

      while (performance.now() - tPatch <= 500) {
        const gAfter = await httpReq<ChirpDTO>(
          baseUrl,
          `/api/v1/chirps/${targetId}`,
        );
        assert(
          gAfter.status === 200,
          `Post-PATCH GET failed: ${gAfter.status}`,
        );
        postPatchCacheHeader = gAfter.headers.get("x-cache") ?? "";
        if (gAfter.json?.text === newText) {
          cacheStalenessMs = Math.round(performance.now() - tPatch);
          fresh = true;
          break;
        }
        await sleep(50);
      }
      assert(
        fresh,
        `Cache remained stale > 500ms after PATCH on /api/v1/chirps/${targetId}`,
      );
      assert(
        postPatchCacheHeader === "MISS",
        `Expected X-Cache: MISS immediately after PATCH invalidation, got ${postPatchCacheHeader}`,
      );

      const gWarmNew = await httpReq<ChirpDTO>(
        baseUrl,
        `/api/v1/chirps/${targetId}`,
      );
      assert(
        gWarmNew.status === 200 && gWarmNew.json?.text === newText &&
          gWarmNew.headers.get("x-cache") === "HIT",
        `Expected post-invalidation HIT with fresh text, got x-cache=${
          gWarmNew.headers.get("x-cache")
        }`,
      );

      const targetOnPage1 = pageWarm.json?.items.some((x) =>
        x.id === targetId
      ) ?? false;
      const pageAfterPatch = await httpReq<{ items: ChirpDTO[] }>(
        baseUrl,
        "/api/v1/chirps?page=1",
      );
      assert(
        pageAfterPatch.status === 200,
        `Post-PATCH /api/v1/chirps?page=1 failed: ${pageAfterPatch.status}`,
      );
      if (targetOnPage1) {
        assert(
          pageAfterPatch.headers.get("x-cache") === "MISS",
          `Expected /api/v1/chirps?page=1 invalidation X-Cache: MISS after PATCH, got ${
            pageAfterPatch.headers.get("x-cache")
          }`,
        );
        const updatedOnPage1 = pageAfterPatch.json?.items.find((x) =>
          x.id === targetId
        );
        assert(
          updatedOnPage1?.text === newText,
          `Expected updated text on /api/v1/chirps?page=1 after PATCH`,
        );
      }

      return { targetId, cacheStalenessMs, targetOnPage1 };
    }),
  );

  // 9. OpenAPI 3.x Spec + Live Fuzz Checks
  checks.push(
    await runCheck(9, "openapi_fuzz", async () => {
      interface OpenApiDoc {
        openapi?: string;
        paths?: Record<string, unknown>;
        components?: { schemas?: Record<string, unknown> };
      }
      const spec = await httpReq<OpenApiDoc>(baseUrl, "/api/openapi.json");
      assert(
        spec.status === 200 && spec.json,
        `GET /api/openapi.json expected 200 JSON, got ${spec.status}`,
      );
      assert(
        typeof spec.json.openapi === "string" &&
          /^3\.(0|1)\./.test(spec.json.openapi),
        `Expected OpenAPI 3.0.x or 3.1.x, got ${spec.json.openapi}`,
      );
      const requiredPaths = [
        "/api/v1/chirps",
        "/api/v1/chirps/{id}",
        "/api/v1/feed",
        "/api/v1/feed/chirps",
        "/api/v1/workflows/publish",
        "/api/v1/admin/dlq",
      ];
      const paths = spec.json.paths ?? {};
      for (const p of requiredPaths) {
        assert(Boolean(paths[p]), `OpenAPI spec missing required path: ${p}`);
      }
      const schemas = spec.json.components?.schemas ?? {};
      const schemaNames = Object.keys(schemas);
      assert(
        schemaNames.length >= 2,
        `Expected OpenAPI component schemas >= 2, got ${schemaNames.length}`,
      );

      // Fuzz probes must return structured 4xx, never 5xx
      const fuzz1 = await httpReq(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        rawBody: "{not-valid-json",
      });
      assert(
        fuzz1.status >= 400 && fuzz1.status < 500,
        `Malformed JSON fuzz expected 4xx, got ${fuzz1.status}`,
      );

      const fuzz2 = await httpReq(baseUrl, "/api/v1/chirps/999999999");
      assert(
        fuzz2.status === 404,
        `Missing ID fuzz expected 404, got ${fuzz2.status}`,
      );

      const fuzz3 = await httpReq(baseUrl, "/api/v1/chirps/not-a-number");
      assert(
        fuzz3.status >= 400 && fuzz3.status < 500,
        `Non-numeric ID fuzz expected 4xx, got ${fuzz3.status}`,
      );

      const fuzz4 = await httpReq(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        body: { text: 12345, authorId: "bad" },
      });
      assert(
        fuzz4.status >= 400 && fuzz4.status < 500,
        `Wrong field types fuzz expected 4xx, got ${fuzz4.status}`,
      );

      return {
        openapiVersion: spec.json.openapi,
        pathCount: Object.keys(paths).length,
        schemaCount: schemaNames.length,
      };
    }),
  );

  // 10. OTLP Tracing Propagated Through Queue
  checks.push(
    await runCheck(10, "otlp_traces", async () => {
      assert(
        otelContainer.length > 0 || tracesPath.length > 0,
        "Check #10 requires --otel-container or --traces-path to inspect exported OTLP spans",
      );

      const traceId = randomHex(16);
      const parentSpanId = randomHex(8);
      const traceparent = `00-${traceId}-${parentSpanId}-01`;

      const post = await httpReq<ChirpDTO>(baseUrl, "/api/v1/feed/chirps", {
        method: "POST",
        token: writer2Token,
        headers: {
          "Idempotency-Key": `otlp-${runSuffix}`,
          "traceparent": traceparent,
        },
        body: { text: `OTLP propagated chirp ${runSuffix}`, authorId: 1 },
      });
      assert(
        post.status === 201 && post.json?.id,
        `OTLP POST /api/v1/feed/chirps failed: ${post.status} ${post.text}`,
      );
      const chirpId = post.json.id;

      // Wait until outbox worker writes audit_log
      let auditTraceId = "";
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const a = await httpReq<{ status: string; trace_id: string }>(
          baseUrl,
          `/api/v1/admin/audit/${chirpId}`,
          {
            token: adminToken,
          },
        );
        if (a.status === 200 && a.json?.status === "processed") {
          auditTraceId = normalizeTraceId(a.json.trace_id ?? "");
          break;
        }
        await sleep(250);
      }
      assert(
        auditTraceId.length > 0,
        `audit_log row missing for OTLP chirp ${chirpId}`,
      );
      assert(
        auditTraceId === traceId,
        `audit_log.trace_id mismatch: expected ${traceId}, got ${auditTraceId}`,
      );

      // Give OTel collector batch (200ms) + file flush (200ms) time to materialize spans
      await sleep(800);

      let targetTracesFile = tracesPath;
      let tempDir = "";
      if (otelContainer.length > 0) {
        if (!targetTracesFile) {
          tempDir = await Deno.makeTempDir();
          targetTracesFile = `${tempDir}/traces.jsonl`;
        }
        const cp = await runShell(
          `docker cp ${otelContainer}:/out/traces.jsonl ${
            JSON.stringify(targetTracesFile)
          }`,
          {
            DOCKER_HOST: dockerHost,
          },
        );
        assert(
          cp.code === 0,
          `Failed to copy traces.jsonl from ${otelContainer}: ${cp.stderr}`,
        );
      }

      try {
        const raw = await Deno.readTextFile(targetTracesFile);
        const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
        const matchedServices = new Map<string, number>();
        const uniqueSpanIds = new Set<string>();

        for (const line of lines) {
          let doc: {
            resourceSpans?: Array<{
              resource?: {
                attributes?: Array<
                  { key?: string; value?: { stringValue?: string } }
                >;
              };
              scopeSpans?: Array<{
                spans?: Array<
                  {
                    traceId?: string;
                    spanId?: string;
                    name?: string;
                    kind?: number;
                  }
                >;
              }>;
            }>;
          };
          try {
            doc = JSON.parse(line);
          } catch {
            continue;
          }
          for (const rs of doc.resourceSpans ?? []) {
            const svcAttr = rs.resource?.attributes?.find((a) =>
              a.key === "service.name"
            );
            const svcName = svcAttr?.value?.stringValue ?? "unknown";
            for (const ss of rs.scopeSpans ?? []) {
              for (const sp of ss.spans ?? []) {
                if (sp.traceId && normalizeTraceId(sp.traceId) === traceId) {
                  matchedServices.set(
                    svcName,
                    (matchedServices.get(svcName) ?? 0) + 1,
                  );
                  if (sp.spanId) uniqueSpanIds.add(sp.spanId);
                }
              }
            }
          }
        }

        const bffSpanCount = matchedServices.get("feed-bff") ?? 0;
        const chirpsSpanCount = matchedServices.get("chirps-service") ?? 0;
        assert(
          bffSpanCount >= 1,
          `Expected >= 1 OTLP span for service.name=feed-bff with traceId=${traceId}, found ${bffSpanCount}`,
        );
        assert(
          chirpsSpanCount >= 2,
          `Expected >= 2 OTLP spans for service.name=chirps-service (HTTP + async worker) with traceId=${traceId}, found ${chirpsSpanCount}`,
        );
        assert(
          uniqueSpanIds.size >= 3,
          `Expected >= 3 distinct OTLP spanIds across trace, got ${uniqueSpanIds.size}`,
        );

        return {
          traceId,
          auditTraceId,
          bffSpanCount,
          chirpsSpanCount,
          totalMatchedSpans: uniqueSpanIds.size,
        };
      } finally {
        if (tempDir) {
          await Deno.remove(tempDir, { recursive: true }).catch(() => {});
        }
      }
    }),
  );

  // 11. Zero-Downtime Schema Migration (migrate-v2) Under 50 RPS Live Traffic
  checks.push(
    await runCheck(11, "migrate_v2_zero_downtime", async () => {
      assert(migrateV2Cmd.length > 0, "--migrate-v2-cmd is required");

      let stop = false;
      let totalRequests = 0;
      let error5xxCount = 0;
      let unexpectedStatusCount = 0;
      let writeSubmitted = 0;
      const pending: Promise<void>[] = [];

      const workerLoop = async () => {
        let tick = 0;
        const start = performance.now();
        while (!stop) {
          const targetElapsed = tick * 20; // 1 request every 20ms = 50 RPS
          const nowElapsed = performance.now() - start;
          if (nowElapsed < targetElapsed) {
            await sleep(targetElapsed - nowElapsed);
          }
          if (stop) break;
          const seq = tick++;
          const p = (async () => {
            totalRequests++;
            // Keep writes <= 2 on writer2Token to preserve strict quota headroom when quotaMax=10
            if ((seq === 30 || seq === 90) && writeSubmitted < 2) {
              writeSubmitted++;
              const r = await httpReq(baseUrl, "/api/v1/chirps", {
                method: "POST",
                token: writer2Token,
                headers: {
                  "Idempotency-Key": `migv2-live-${runSuffix}-${seq}`,
                },
                body: {
                  text: `During migrate-v2 ${runSuffix} #${seq}`,
                  authorId: 1,
                },
              }).catch(() => ({
                status: 599,
                headers: new Headers(),
                text: "network error",
                json: null,
              }));
              if (r.status >= 500) error5xxCount++;
              else if (r.status !== 201) unexpectedStatusCount++;
            } else if (seq % 4 === 0) {
              const id = 1 + (seq % 200);
              const r = await httpReq(baseUrl, `/api/v1/chirps/${id}`).catch(
                () => ({
                  status: 599,
                  headers: new Headers(),
                  text: "network error",
                  json: null,
                }),
              );
              if (r.status >= 500) error5xxCount++;
              else if (r.status !== 200) unexpectedStatusCount++;
            } else {
              const r = await httpReq(baseUrl, "/api/v1/feed?page=1").catch(
                () => ({
                  status: 599,
                  headers: new Headers(),
                  text: "network error",
                  json: null,
                }),
              );
              if (r.status >= 500) error5xxCount++;
              else if (r.status !== 200) unexpectedStatusCount++;
            }
          })();
          pending.push(p);
        }
      };

      const loadPromise = workerLoop();
      await sleep(750);
      const migRes = await runShell(migrateV2Cmd, { DOCKER_HOST: dockerHost });
      await sleep(1250);
      stop = true;
      await loadPromise;
      await Promise.all(pending);

      assert(
        migRes.code === 0,
        `migrate-v2 failed (${migRes.code}): ${migRes.stderr}`,
      );
      assert(
        totalRequests >= 100,
        `Expected >= 100 requests during 50 RPS window, got ${totalRequests}`,
      );
      assert(
        error5xxCount === 0,
        `Detected ${error5xxCount} HTTP 5xx/network errors during migrate-v2`,
      );
      assert(
        unexpectedStatusCount === 0,
        `Detected ${unexpectedStatusCount} non-200/201 responses during migrate-v2`,
      );

      const tagged = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps", {
        method: "POST",
        token: adminToken,
        headers: { "Idempotency-Key": `migv2-tag-${runSuffix}` },
        body: { text: `tagged-${runSuffix}`, authorId: 1, tags: "v2,release" },
      });
      assert(
        tagged.status === 201 && tagged.json?.id,
        `Post-migration tagged write failed: ${tagged.status} ${tagged.text}`,
      );
      assert(
        tagged.json.tags === "v2,release",
        `Expected created chirp tags="v2,release", got ${tagged.json.tags}`,
      );

      const fetched = await httpReq<ChirpDTO>(
        baseUrl,
        `/api/v1/chirps/${tagged.json.id}`,
      );
      assert(
        fetched.status === 200 && fetched.json?.tags === "v2,release",
        `GET post-migration tagged chirp mismatch: ${fetched.status} ${fetched.text}`,
      );

      const v1Seed = await httpReq<ChirpDTO>(baseUrl, "/api/v1/chirps/1");
      assert(
        v1Seed.status === 200 &&
          (v1Seed.json?.tags === null || v1Seed.json?.tags === undefined),
        "v1 seed row broke after migrate-v2",
      );

      return {
        totalRequests,
        error5xxCount,
        unexpectedStatusCount,
        v2ChirpId: tagged.json.id,
        v2Tags: fetched.json.tags,
      };
    }),
  );

  const finishedAt = new Date().toISOString();
  const passedCount = checks.filter((c) => c.passed).length;
  const report: ConformanceReport = {
    baseUrl,
    startedAt,
    finishedAt,
    passedCount,
    totalCount: checks.length,
    allPassed: passedCount === checks.length,
    checks,
  };

  const formatted = JSON.stringify(report, null, 2);
  if (outPath) {
    await Deno.writeTextFile(outPath, formatted + "\n");
  }
  console.log(formatted);
  if (!report.allPassed) {
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
