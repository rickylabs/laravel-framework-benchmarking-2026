/**
 * Frozen black-box HTTP conformance suite for the 3-lane paired AI build-cost trial.
 * NEVER shown to any lane agent.
 *
 * Usage:
 *   deno run -A extended/ai-bench/frozen-suite.ts --base-url http://127.0.0.1:8091 [--after-restart] [--created-id <id>]
 */

import { parseArgs } from "jsr:@std/cli@1/parse-args";

interface ProbeResult {
  id: string;
  passed: boolean;
  detail: string;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function req(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; json: unknown; text: string }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function runPreRestart(baseUrl: string, token: string): Promise<{
  results: ProbeResult[];
  createdId: number | null;
  createdText: string;
}> {
  const results: ProbeResult[] = [];
  let createdId: number | null = null;
  const createdText = `ai-bench-${crypto.randomUUID().slice(0, 8)}`;

  async function probe(id: string, fn: () => Promise<string>) {
    try {
      const detail = await fn();
      results.push({ id, passed: true, detail });
    } catch (err) {
      results.push({
        id,
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await probe("up-health", async () => {
    const r = await req(baseUrl, "/up");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    return "HTTP 200";
  });

  await probe("feed-page-1", async () => {
    const r = await req(baseUrl, "/api/v1/chirps");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const body = r.json as Record<string, unknown>;
    assert(body && Array.isArray(body.results), "missing results[]");
    assert(body.results.length === 50, `expected 50 rows, got ${body.results.length}`);
    assert(typeof body.count === "number" && body.count >= 55, `expected count >= 55, got ${body.count}`);
    assert(typeof body.next === "string" && body.next.includes("page=2"), `expected next page=2, got ${body.next}`);
    const first = body.results[0] as Record<string, unknown>;
    assert(first && typeof first.id === "number" && typeof first.text === "string", "invalid chirp item");
    assert(first.author && typeof (first.author as Record<string, unknown>).username === "string", "missing nested author");
    return `50 rows, count=${body.count}`;
  });

  await probe("feed-page-2", async () => {
    const r = await req(baseUrl, "/api/v1/chirps?page=2");
    assert(r.status === 200, `expected 200, got ${r.status}`);
    const body = r.json as Record<string, unknown>;
    assert(body && Array.isArray(body.results) && body.results.length >= 5, "expected >= 5 rows on page 2");
    assert(typeof body.previous === "string", "expected previous link on page 2");
    return `${body.results.length} rows on page 2`;
  });

  await probe("detail-200-and-404", async () => {
    const ok = await req(baseUrl, "/api/v1/chirps/1");
    assert(ok.status === 200, `expected 200 on chirp 1, got ${ok.status}`);
    const chirp = ok.json as Record<string, unknown>;
    assert(chirp && chirp.id === 1 && chirp.author, "missing chirp 1 author");

    const miss = await req(baseUrl, "/api/v1/chirps/999999");
    assert(miss.status === 404, `expected 404 on missing chirp, got ${miss.status}`);
    return "200 for id=1, 404 for id=999999";
  });

  await probe("post-auth-rejected", async () => {
    const noAuth = await req(baseUrl, "/api/v1/chirps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "unauthorized chirp" }),
    });
    assert(noAuth.status === 401, `expected 401 without token, got ${noAuth.status}`);

    const badAuth = await req(baseUrl, "/api/v1/chirps", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ text: "bad token chirp" }),
    });
    assert(badAuth.status === 401, `expected 401 with bad token, got ${badAuth.status}`);
    return "401 on missing and invalid bearer tokens";
  });

  await probe("post-validation-rejected", async () => {
    const r = await req(baseUrl, "/api/v1/chirps", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: "   " }),
    });
    assert(r.status === 422 || r.status === 400, `expected 400/422, got ${r.status}`);
    return `HTTP ${r.status} for blank text`;
  });

  await probe("post-create-persisted", async () => {
    const r = await req(baseUrl, "/api/v1/chirps", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: createdText, authorId: 2 }),
    });
    assert(r.status === 201 || r.status === 200, `expected 201/200, got ${r.status}: ${r.text}`);
    const obj = r.json as Record<string, unknown>;
    assert(obj && typeof obj.id === "number" && obj.text === createdText, "created chirp mismatch");
    createdId = obj.id;
    const fetched = await req(baseUrl, `/api/v1/chirps/${createdId}`);
    assert(fetched.status === 200, `created chirp fetch failed: ${fetched.status}`);
    return `created id=${createdId}`;
  });

  await probe("post-rate-limit-429", async () => {
    // Send additional valid POSTs until 429 triggers (validation + create above may have used 1-2 tokens).
    let hit429: { status: number; headers: Headers } | null = null;
    for (let i = 0; i < 8; i++) {
      const r = await req(baseUrl, "/api/v1/chirps", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: `quota-probe-${i}`, authorId: 1 }),
      });
      if (r.status === 429) {
        hit429 = r;
        break;
      }
      assert(r.status === 201 || r.status === 200, `unexpected status before 429: ${r.status}`);
    }
    assert(hit429 !== null, "never triggered HTTP 429 after 8 POST writes");
    const retryAfter = hit429.headers.get("retry-after");
    assert(retryAfter !== null && Number.parseFloat(retryAfter) >= 1, `missing/invalid Retry-After header: ${retryAfter}`);
    return `HTTP 429 with Retry-After=${retryAfter}`;
  });

  await probe("openapi-spec", async () => {
    let r = await req(baseUrl, "/api/openapi.json");
    if (r.status !== 200) {
      r = await req(baseUrl, "/openapi.json");
    }
    assert(r.status === 200, `expected 200 on openapi.json, got ${r.status}`);
    const spec = r.json as Record<string, unknown>;
    assert(spec && typeof spec.openapi === "string" && spec.openapi.startsWith("3."), "missing openapi 3.x field");
    const pathsStr = JSON.stringify(spec.paths ?? {});
    assert(pathsStr.includes("chirps"), "openapi paths do not document chirps");
    return `OpenAPI ${spec.openapi}`;
  });

  return { results, createdId, createdText };
}

async function runAfterRestart(
  baseUrl: string,
  createdId: number,
  expectedText: string,
): Promise<ProbeResult[]> {
  try {
    const r = await req(baseUrl, `/api/v1/chirps/${createdId}`);
    assert(r.status === 200, `expected 200 after restart for id=${createdId}, got ${r.status}`);
    const obj = r.json as Record<string, unknown>;
    assert(obj && obj.text === expectedText, `text mismatch after restart: ${String(obj?.text)}`);
    return [{
      id: "restart-persistence",
      passed: true,
      detail: `id=${createdId} survived full process restart`,
    }];
  } catch (err) {
    return [{
      id: "restart-persistence",
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
    }];
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["base-url", "token", "created-id", "expected-text"],
    boolean: ["after-restart"],
  });
  const baseUrl = (args["base-url"] ?? "").replace(/\/$/, "");
  if (!baseUrl) {
    console.error("Missing --base-url");
    Deno.exit(2);
  }
  const token = args.token ?? "bench-secret-token";
  if (args["after-restart"]) {
    const id = Number.parseInt(args["created-id"] ?? "0", 10);
    const out = await runAfterRestart(baseUrl, id, args["expected-text"] ?? "");
    console.log(JSON.stringify({ results: out }, null, 2));
    Deno.exit(out.every((r) => r.passed) ? 0 : 1);
  } else {
    const out = await runPreRestart(baseUrl, token);
    console.log(JSON.stringify(out, null, 2));
    Deno.exit(out.results.every((r) => r.passed) ? 0 : 1);
  }
}
