import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { type BurstResult, runHttpBurst } from "../../shared/harness-lib.ts";

export interface S2Stats {
  mode: string;
  cacheHits: number;
  cacheMisses: number;
  internalHops: number;
}

export interface S2Result {
  track: "s2";
  baseUrl: string;
  mode: string;
  authAndValidationCheck: {
    missingAuthStatus: number;
    invalidAuthStatus: number;
    invalidAuthorStatus: number;
    passed: boolean;
  };
  cacheAndTracingCheck: {
    firstXCache: string;
    secondXCache: string;
    afterInvalidateXCache: string;
    invalidateMs: number;
    hopsVerified: boolean;
    traceForwarded: boolean;
    passed: boolean;
  };
  uncachedBffLoad: BurstResult;
  cachedBffLoad: BurstResult;
  finalStats: S2Stats;
  passed: boolean;
}

export interface S2Options {
  baseUrl: string;
  token?: string;
  concurrency?: number;
  durationMs?: number;
}

interface DashboardHop {
  service?: string;
  traceId?: string;
  authorized?: boolean;
}

interface DashboardBody {
  authorId?: number;
  mode?: string;
  authorStats?: { authorId?: number };
  feed?: unknown[];
  unreadCount?: number;
  traceparent?: string;
  hops?: DashboardHop[];
}

export async function runS2(opts: S2Options): Promise<S2Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const token = opts.token ?? "tok-reader";
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // Auth & validation baseline checks
  const unauthRes = await fetch(`${baseUrl}/bff/dashboard?authorId=1`);
  await unauthRes.arrayBuffer();
  const badAuthRes = await fetch(`${baseUrl}/bff/dashboard?authorId=1`, {
    headers: { authorization: "Bearer tok-invalid-bad" },
  });
  await badAuthRes.arrayBuffer();
  const badAuthorRes = await fetch(`${baseUrl}/bff/dashboard?authorId=999`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await badAuthorRes.arrayBuffer();

  const authAndValidationCheck = {
    missingAuthStatus: unauthRes.status,
    invalidAuthStatus: badAuthRes.status,
    invalidAuthorStatus: badAuthorRes.status,
    passed: unauthRes.status === 401 &&
      badAuthRes.status === 401 &&
      (badAuthorRes.status === 400 || badAuthorRes.status === 422),
  };

  // Cache MISS -> HIT -> invalidate -> MISS + traceparent forwarding verification
  const inv0 = await fetch(`${baseUrl}/bff/invalidate`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ authorId: 1 }),
  });
  await inv0.arrayBuffer();

  const traceId = "abcdef0123456789abcdef0123456789";
  const traceparent = `00-${traceId}-0123456789abcdef-01`;
  const r1 = await fetch(`${baseUrl}/bff/dashboard?authorId=1`, {
    headers: {
      authorization: `Bearer ${token}`,
      traceparent,
    },
  });
  const b1 = await r1.json() as DashboardBody;
  const firstXCache = (r1.headers.get("x-cache") ?? "").toUpperCase();

  const hops = Array.isArray(b1.hops) ? b1.hops : [];
  const hopsVerified = hops.length === 3 &&
    hops.every((h) => h.authorized === true) &&
    b1.authorStats?.authorId === 1 &&
    Array.isArray(b1.feed) &&
    b1.feed.length === 20 &&
    typeof b1.unreadCount === "number";
  const traceForwarded = hops.length === 3 &&
    hops.every((h) => h.traceId === traceId);

  const r2 = await fetch(`${baseUrl}/bff/dashboard?authorId=1`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await r2.arrayBuffer();
  const secondXCache = (r2.headers.get("x-cache") ?? "").toUpperCase();

  const tInv = performance.now();
  const invRes = await fetch(`${baseUrl}/bff/invalidate`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ authorId: 1 }),
  });
  await invRes.arrayBuffer();
  const r3 = await fetch(`${baseUrl}/bff/dashboard?authorId=1`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await r3.arrayBuffer();
  const invalidateMs = Number((performance.now() - tInv).toFixed(2));
  const afterInvalidateXCache = (r3.headers.get("x-cache") ?? "").toUpperCase();

  const cacheAndTracingCheck = {
    firstXCache,
    secondXCache,
    afterInvalidateXCache,
    invalidateMs,
    hopsVerified,
    traceForwarded,
    passed: firstXCache === "MISS" &&
      secondXCache === "HIT" &&
      afterInvalidateXCache === "MISS" &&
      hopsVerified &&
      traceForwarded,
  };

  // Uncached 3-hop BFF composition throughput (isolates in-process vs HTTP loopback)
  const conc = opts.concurrency ?? 16;
  const dur = opts.durationMs ?? 4000;
  const uncachedBffLoad = await runHttpBurst({
    concurrency: conc,
    durationMs: dur,
    requestFn: async (seq) => {
      const authorId = 1 + (seq % 10);
      const r = await fetch(
        `${baseUrl}/bff/dashboard?authorId=${authorId}&bypassCache=1`,
        { headers: { authorization: `Bearer ${token}`, traceparent } },
      );
      await r.arrayBuffer();
      return r.status === 200;
    },
  });

  // Prime authorId=2 cache, then measure warm cached BFF throughput
  const prime = await fetch(`${baseUrl}/bff/dashboard?authorId=2`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await prime.arrayBuffer();
  const cachedBffLoad = await runHttpBurst({
    concurrency: conc,
    durationMs: Math.min(dur, 2500),
    requestFn: async () => {
      const r = await fetch(`${baseUrl}/bff/dashboard?authorId=2`, {
        headers: { authorization: `Bearer ${token}` },
      });
      await r.arrayBuffer();
      return r.status === 200;
    },
  });

  const statsRes = await fetch(`${baseUrl}/stats`);
  const finalStats = await statsRes.json() as S2Stats;
  const mode = b1.mode ?? finalStats.mode ?? "unknown";
  const passed = authAndValidationCheck.passed &&
    cacheAndTracingCheck.passed &&
    uncachedBffLoad.errors === 0 &&
    cachedBffLoad.errors === 0 &&
    finalStats.cacheHits > 0 &&
    finalStats.internalHops >= 6;

  return {
    track: "s2",
    baseUrl,
    mode,
    authAndValidationCheck,
    cacheAndTracingCheck,
    uncachedBffLoad,
    cachedBffLoad,
    finalStats,
    passed,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["url", "token", "concurrency", "duration-ms"],
  });
  const out = await runS2({
    baseUrl: String(args.url ?? "http://127.0.0.1:8000"),
    token: args.token ? String(args.token) : undefined,
    concurrency: args.concurrency ? Number(args.concurrency) : undefined,
    durationMs: args["duration-ms"] ? Number(args["duration-ms"]) : undefined,
  });
  console.log(JSON.stringify(out, null, 2));
}
