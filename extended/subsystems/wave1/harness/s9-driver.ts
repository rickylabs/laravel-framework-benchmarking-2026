import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { percentile } from "../../../../harness/analyze.ts";

export interface S9OpResult {
  op: "pk" | "page" | "jsonb" | "bulk" | "lock";
  concurrency: number;
  requests: number;
  errors: number;
  rps: number;
  rowsPerSec?: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export interface S9Result {
  track: "s9";
  baseUrl: string;
  correctness: {
    pkOk: boolean;
    pageOk: boolean;
    jsonbOk: boolean;
    bulkOk: boolean;
    lockLostUpdates: number;
    passed: boolean;
  };
  ops: S9OpResult[];
}

export interface S9Options {
  baseUrl: string;
  concurrency?: number;
  bulkConcurrency?: number;
  durationMs?: number;
}

interface ChirpRow {
  id: number;
  text: string;
  author_id: number;
  attributes: { category?: string; priority?: number };
  counter: number;
  author?: { id: number; username: string };
}

async function benchOp(
  op: S9OpResult["op"],
  concurrency: number,
  durationMs: number,
  fn: (workerId: number, iter: number) => Promise<boolean>,
): Promise<S9OpResult> {
  const latencies: number[] = [];
  let requests = 0;
  let errors = 0;
  const tStart = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, w) => {
      let iter = 0;
      while (performance.now() - tStart < durationMs) {
        const t0 = performance.now();
        const ok = await fn(w, iter++).catch(() => false);
        const dt = performance.now() - t0;
        if (ok) {
          requests++;
          latencies.push(dt);
        } else {
          errors++;
        }
      }
    }),
  );

  const elapsedSec = Math.max(0.001, (performance.now() - tStart) / 1000);
  const sorted = [...latencies].sort((a, b) => a - b);
  const rps = Number((requests / elapsedSec).toFixed(2));
  const res: S9OpResult = {
    op,
    concurrency,
    requests,
    errors,
    rps,
    p50Ms: Number((percentile(sorted, 50) ?? 0).toFixed(2)),
    p95Ms: Number((percentile(sorted, 95) ?? 0).toFixed(2)),
    p99Ms: Number((percentile(sorted, 99) ?? 0).toFixed(2)),
  };
  if (op === "bulk") {
    res.rowsPerSec = Number((rps * 100).toFixed(2));
  }
  if (requests === 0 || errors > 0) {
    throw new Error(`S9 op=${op} failed: ok=${requests}, errors=${errors}`);
  }
  return res;
}

export async function runS9(opts: S9Options): Promise<S9Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // 1. Correctness validation
  const pkRes = await fetch(`${baseUrl}/orm/pk/1`);
  if (pkRes.status !== 200) {
    throw new Error(`GET /orm/pk/1 failed: ${pkRes.status}`);
  }
  const pkJson = await pkRes.json() as ChirpRow;
  const initialCounter = Number(pkJson.counter ?? 0);
  const pkOk = pkJson.id === 1 && pkJson.author?.id === pkJson.author_id &&
    typeof pkJson.author?.username === "string";
  if (!pkOk) {
    throw new Error(`Invalid /orm/pk/1 payload: ${JSON.stringify(pkJson)}`);
  }

  const pk404 = await fetch(`${baseUrl}/orm/pk/99999999`);
  await pk404.arrayBuffer();
  if (pk404.status !== 404) {
    throw new Error(`Expected 404 for missing PK, got ${pk404.status}`);
  }

  const pageRes = await fetch(`${baseUrl}/orm/page?page=1`);
  if (pageRes.status !== 200) {
    throw new Error(`GET /orm/page failed: ${pageRes.status}`);
  }
  const pageJson = await pageRes.json() as {
    items: ChirpRow[];
    count: number;
    page: number;
  };
  const pageOk = Array.isArray(pageJson.items) &&
    pageJson.items.length === 50 &&
    pageJson.count >= 1000 && pageJson.page === 1;
  if (!pageOk) {
    throw new Error(
      `Invalid /orm/page payload: items=${pageJson.items?.length}, count=${pageJson.count}`,
    );
  }

  const jsonbRes = await fetch(
    `${baseUrl}/orm/jsonb?category=tech&minPriority=3`,
  );
  if (jsonbRes.status !== 200) {
    throw new Error(`GET /orm/jsonb failed: ${jsonbRes.status}`);
  }
  const jsonbJson = await jsonbRes.json() as {
    items: ChirpRow[];
    count: number;
  };
  const jsonbOk = Array.isArray(jsonbJson.items) &&
    jsonbJson.items.length > 0 &&
    jsonbJson.items.every((r) =>
      r.attributes?.category === "tech" &&
      Number(r.attributes?.priority ?? 0) >= 3
    );
  if (!jsonbOk) {
    throw new Error(
      `Invalid /orm/jsonb response: count=${jsonbJson.items?.length}`,
    );
  }

  const bulkRes = await fetch(`${baseUrl}/orm/bulk`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: 100 }),
  });
  if (bulkRes.status !== 201) {
    throw new Error(`POST /orm/bulk failed: ${bulkRes.status}`);
  }
  const bulkJson = await bulkRes.json() as { inserted: number };
  const pageAfterBulk = await fetch(`${baseUrl}/orm/page?page=1`).then((r) =>
    r.json()
  ) as {
    count: number;
  };
  const bulkOk = bulkJson.inserted === 100 &&
    pageAfterBulk.count >= pageJson.count + 100;
  if (!bulkOk) {
    throw new Error(
      `Bulk verify failed: inserted=${bulkJson.inserted}, beforeCount=${pageJson.count}, afterCount=${pageAfterBulk.count}`,
    );
  }

  // Row-lock lost-update concurrency test (16 concurrent increments on id=1)
  const lockConcTest = 16;
  const lockBurst = await Promise.all(
    Array.from({ length: lockConcTest }, async () => {
      const r = await fetch(`${baseUrl}/orm/lock/1`, { method: "POST" });
      if (r.status !== 200) {
        throw new Error(`POST /orm/lock/1 failed: ${r.status}`);
      }
      return await r.json() as { id: number; counter: number };
    }),
  );
  const distinctCounters = new Set(lockBurst.map((x) => x.counter));
  const afterLockPk = await fetch(`${baseUrl}/orm/pk/1`).then((r) =>
    r.json()
  ) as ChirpRow;
  const lockLostUpdates = Math.abs(
    (initialCounter + lockConcTest) - Number(afterLockPk.counter),
  ) + (distinctCounters.size === lockConcTest ? 0 : 1);
  if (lockLostUpdates !== 0) {
    throw new Error(
      `Row lock lost-update detected: start=${initialCounter}, expected=${
        initialCounter + lockConcTest
      }, actual=${afterLockPk.counter}, distinct=${distinctCounters.size}`,
    );
  }

  // 2. Throughput benchmarks
  const conc = opts.concurrency ?? 16;
  const bulkConc = opts.bulkConcurrency ?? 4;
  const durationMs = opts.durationMs ?? 5000;

  const ops: S9OpResult[] = [];
  ops.push(
    await benchOp("pk", conc, durationMs, async (w, iter) => {
      const id = 1 + ((w * 37 + iter) % 1000);
      const r = await fetch(`${baseUrl}/orm/pk/${id}`);
      await r.arrayBuffer();
      return r.status === 200;
    }),
  );
  ops.push(
    await benchOp("page", conc, durationMs, async (_w, iter) => {
      const page = 1 + (iter % 5);
      const r = await fetch(`${baseUrl}/orm/page?page=${page}`);
      await r.arrayBuffer();
      return r.status === 200;
    }),
  );
  ops.push(
    await benchOp("jsonb", conc, durationMs, async () => {
      const r = await fetch(`${baseUrl}/orm/jsonb?category=tech&minPriority=3`);
      await r.arrayBuffer();
      return r.status === 200;
    }),
  );
  ops.push(
    await benchOp("bulk", bulkConc, durationMs, async () => {
      const r = await fetch(`${baseUrl}/orm/bulk`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count: 100 }),
      });
      await r.arrayBuffer();
      return r.status === 201;
    }),
  );
  ops.push(
    await benchOp("lock", conc, durationMs, async () => {
      const r = await fetch(`${baseUrl}/orm/lock/1`, { method: "POST" });
      await r.arrayBuffer();
      return r.status === 200;
    }),
  );

  return {
    track: "s9",
    baseUrl,
    correctness: {
      pkOk,
      pageOk,
      jsonbOk,
      bulkOk,
      lockLostUpdates,
      passed: true,
    },
    ops,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["base-url", "concurrency", "duration-ms", "out"],
  });
  const baseUrl = String(args["base-url"] ?? "");
  if (!baseUrl) {
    console.error("Missing --base-url");
    Deno.exit(2);
  }
  const res = await runS9({
    baseUrl,
    concurrency: args.concurrency ? Number(args.concurrency) : undefined,
    durationMs: args["duration-ms"] ? Number(args["duration-ms"]) : undefined,
  });
  const json = JSON.stringify(res, null, 2);
  if (args.out) await Deno.writeTextFile(String(args.out), json + "\n");
  console.log(json);
}
