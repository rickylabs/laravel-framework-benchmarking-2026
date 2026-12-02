import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import {
  type BurstResult,
  openSseConnection,
  runHttpBurst,
} from "../../shared/harness-lib.ts";

export interface S8Stats {
  authorizedRequests: number;
  rejected401: number;
  rejected403: number;
  activeStreams: number;
  revokedCount: number;
}

export interface S8Result {
  track: "s8";
  baseUrl: string;
  rbacCheck: {
    unauthStatus: number;
    badJwtStatus: number;
    readerChirpsStatus: number;
    readerAdminStatus: number;
    writerAdminStatus: number;
    adminStatus: number;
    readerPublishStatus: number;
    passed: boolean;
  };
  revocationCheck: {
    streamDeliveredBeforeRevoke: boolean;
    revokeTerminationMs: number;
    httpStatusAfterRevoke: number;
    streamStatusAfterRevoke: number;
    passed: boolean;
  };
  publicBaseline: BurstResult;
  protectedValid: BurstResult;
  rejected401: BurstResult;
  rejected403: BurstResult;
  authOverheadUs: number;
  throughputRetentionPct: number;
  finalStats: S8Stats;
  passed: boolean;
}

export interface S8Options {
  baseUrl: string;
  readerToken?: string;
  writerToken?: string;
  adminToken?: string;
  concurrency?: number;
  durationMs?: number;
}

async function issueToken(
  baseUrl: string,
  sub: string,
  role: "reader" | "writer" | "admin",
): Promise<string> {
  const res = await fetch(`${baseUrl}/auth/issue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sub, role }),
  });
  if (res.status !== 200) {
    throw new Error(`POST /auth/issue failed: ${res.status}`);
  }
  const body = await res.json() as { token?: string };
  if (!body.token) throw new Error("POST /auth/issue returned no token");
  return body.token;
}

export async function runS8(opts: S8Options): Promise<S8Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const readerToken = opts.readerToken ?? "tok-reader";
  const writerToken = opts.writerToken ?? "tok-writer";
  const adminToken = opts.adminToken ?? "tok-admin";

  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // 1. RBAC + 401/403 correctness
  const unauthRes = await fetch(`${baseUrl}/protected/chirps`);
  await unauthRes.arrayBuffer();
  const badJwtRes = await fetch(`${baseUrl}/protected/chirps`, {
    headers: { authorization: "Bearer bad.jwt.sig" },
  });
  await badJwtRes.arrayBuffer();
  const readerChirpsRes = await fetch(`${baseUrl}/protected/chirps`, {
    headers: { authorization: `Bearer ${readerToken}` },
  });
  await readerChirpsRes.arrayBuffer();
  const readerAdminRes = await fetch(`${baseUrl}/protected/admin`, {
    headers: { authorization: `Bearer ${readerToken}` },
  });
  await readerAdminRes.arrayBuffer();
  const writerAdminRes = await fetch(`${baseUrl}/protected/admin`, {
    headers: { authorization: `Bearer ${writerToken}` },
  });
  await writerAdminRes.arrayBuffer();
  const adminRes = await fetch(`${baseUrl}/protected/admin`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  await adminRes.arrayBuffer();
  const readerPubRes = await fetch(`${baseUrl}/protected/publish`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${readerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "denied" }),
  });
  await readerPubRes.arrayBuffer();

  const rbacCheck = {
    unauthStatus: unauthRes.status,
    badJwtStatus: badJwtRes.status,
    readerChirpsStatus: readerChirpsRes.status,
    readerAdminStatus: readerAdminRes.status,
    writerAdminStatus: writerAdminRes.status,
    adminStatus: adminRes.status,
    readerPublishStatus: readerPubRes.status,
    passed: unauthRes.status === 401 &&
      badJwtRes.status === 401 &&
      readerChirpsRes.status === 200 &&
      readerAdminRes.status === 403 &&
      writerAdminRes.status === 403 &&
      adminRes.status === 200 &&
      readerPubRes.status === 403,
  };

  // 2. Minted HS256 JWT live SSE delivery + revocation <= 2.0s
  const revokableJwt = await issueToken(baseUrl, "usr-revoke-test", "reader");
  const sseConn = await openSseConnection(
    `${baseUrl}/protected/stream`,
    { authorization: `Bearer ${revokableJwt}` },
  );
  let streamDeliveredBeforeRevoke = false;
  let revokeTerminationMs = 2001;
  try {
    const marker = `s8-live-${Date.now()}`;
    const pRes = await fetch(`${baseUrl}/protected/publish`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: marker }),
    });
    await pRes.arrayBuffer();
    if (pRes.status === 200) {
      await sseConn.waitEvent(
        (_seq, d) =>
          typeof d === "object" &&
          d !== null &&
          (d as { text?: string }).text === marker,
        4000,
      );
      streamDeliveredBeforeRevoke = true;
    }

    const tRevoke = performance.now();
    const revRes = await fetch(`${baseUrl}/auth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: revokableJwt }),
    });
    await revRes.arrayBuffer();
    const outcome = await Promise.race([
      sseConn.closedPromise.then(() => "closed" as const),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2000)),
    ]);
    if (outcome === "closed") {
      revokeTerminationMs = Number((performance.now() - tRevoke).toFixed(2));
    }
  } finally {
    sseConn.close();
    await Promise.race([
      sseConn.closedPromise,
      new Promise((r) => setTimeout(r, 500)),
    ]);
  }

  const afterHttp = await fetch(`${baseUrl}/protected/chirps`, {
    headers: { authorization: `Bearer ${revokableJwt}` },
  });
  await afterHttp.arrayBuffer();
  const afterSse = await fetch(
    `${baseUrl}/protected/stream?token=${encodeURIComponent(revokableJwt)}`,
  );
  await afterSse.arrayBuffer();

  const revocationCheck = {
    streamDeliveredBeforeRevoke,
    revokeTerminationMs,
    httpStatusAfterRevoke: afterHttp.status,
    streamStatusAfterRevoke: afterSse.status,
    passed: streamDeliveredBeforeRevoke &&
      revokeTerminationMs <= 2000 &&
      afterHttp.status === 401 &&
      afterSse.status === 401,
  };

  // 3. Throughput & AuthN/AuthZ overhead bursts
  const conc = opts.concurrency ?? 16;
  const dur = opts.durationMs ?? 3000;
  const benchJwt = await issueToken(baseUrl, "usr-bench-load", "reader");

  const publicBaseline = await runHttpBurst({
    concurrency: conc,
    durationMs: dur,
    requestFn: async () => {
      const r = await fetch(`${baseUrl}/public/ping`);
      await r.arrayBuffer();
      return r.status === 200;
    },
  });

  const protectedValid = await runHttpBurst({
    concurrency: conc,
    durationMs: dur,
    requestFn: async () => {
      const r = await fetch(`${baseUrl}/protected/chirps`, {
        headers: { authorization: `Bearer ${benchJwt}` },
      });
      await r.arrayBuffer();
      return r.status === 200;
    },
  });

  const rejected401 = await runHttpBurst({
    concurrency: conc,
    durationMs: Math.min(dur, 2000),
    requestFn: async () => {
      const r = await fetch(`${baseUrl}/protected/chirps`, {
        headers: { authorization: `Bearer ${revokableJwt}` },
      });
      await r.arrayBuffer();
      return r.status === 401;
    },
  });

  const rejected403 = await runHttpBurst({
    concurrency: conc,
    durationMs: Math.min(dur, 2000),
    requestFn: async () => {
      const r = await fetch(`${baseUrl}/protected/admin`, {
        headers: { authorization: `Bearer ${benchJwt}` },
      });
      await r.arrayBuffer();
      return r.status === 403;
    },
  });

  const statsRes = await fetch(`${baseUrl}/stats`);
  const finalStats = await statsRes.json() as S8Stats;

  const authOverheadUs = Math.max(
    0,
    Number(
      ((protectedValid.latencyMs.p50 - publicBaseline.latencyMs.p50) * 1000)
        .toFixed(1),
    ),
  );
  const throughputRetentionPct = publicBaseline.rps > 0
    ? Number(((protectedValid.rps / publicBaseline.rps) * 100).toFixed(2))
    : 0;

  const passed = rbacCheck.passed &&
    revocationCheck.passed &&
    publicBaseline.errors === 0 &&
    protectedValid.errors === 0 &&
    rejected401.errors === 0 &&
    rejected403.errors === 0 &&
    finalStats.authorizedRequests > 0 &&
    finalStats.rejected401 > 0 &&
    finalStats.rejected403 > 0;

  return {
    track: "s8",
    baseUrl,
    rbacCheck,
    revocationCheck,
    publicBaseline,
    protectedValid,
    rejected401,
    rejected403,
    authOverheadUs,
    throughputRetentionPct,
    finalStats,
    passed,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["url", "concurrency", "duration-ms"],
  });
  const out = await runS8({
    baseUrl: String(args.url ?? "http://127.0.0.1:8000"),
    concurrency: args.concurrency ? Number(args.concurrency) : undefined,
    durationMs: args["duration-ms"] ? Number(args["duration-ms"]) : undefined,
  });
  console.log(JSON.stringify(out, null, 2));
}
