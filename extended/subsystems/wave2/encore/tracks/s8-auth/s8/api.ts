import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isMainThread } from "node:worker_threads";
import { api } from "encore.dev/api";
import { type APICallMeta, currentRequest } from "encore.dev";
import { HttpError } from "./encore.service.js";

type Wave2Role = "reader" | "writer" | "admin";

interface AuthPrincipal {
  token: string;
  sub: string;
  role: Wave2Role;
}

interface SseClient {
  token: string;
  resp: ServerResponse;
  closed: boolean;
  close: () => void;
}

const AUTH_SECRET = process.env.AUTH_SECRET || "wave2-s8-benchmark-secret";
const STATIC_TOKENS = new Map<string, { sub: string; role: Wave2Role }>([
  [process.env.READER_TOKEN || "tok-reader", {
    sub: "usr-reader",
    role: "reader",
  }],
  [process.env.WRITER_TOKEN || "tok-writer", {
    sub: "usr-writer",
    role: "writer",
  }],
  [process.env.ADMIN_TOKEN || "tok-admin", { sub: "usr-admin", role: "admin" }],
]);

const JWT_HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: "HS256", typ: "JWT" }),
  "utf8",
).toString("base64url");

const revokedTokens = new Set<string>();
const allClients = new Set<SseClient>();
const byToken = new Map<string, Set<SseClient>>();

let authorizedRequests = 0;
let rejected401 = 0;
let rejected403 = 0;
let seq = 0;
let keepaliveTimer: NodeJS.Timeout | null = null;

function isValidRole(val: unknown): val is Wave2Role {
  return val === "reader" || val === "writer" || val === "admin";
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function extractBearerToken(headerVal: string | undefined): string | null {
  if (!headerVal) return null;
  const m = headerVal.match(/^Bearer\s+(.+)$/i);
  const tok = m?.[1]?.trim();
  return tok && tok.length > 0 ? tok : null;
}

function verifyToken(token: string | null): AuthPrincipal {
  if (!token || revokedTokens.has(token)) {
    rejected401++;
    throw new HttpError(401, "UNAUTHORIZED", "Missing or revoked token.");
  }

  const staticEntry = STATIC_TOKENS.get(token);
  if (staticEntry) {
    return { token, sub: staticEntry.sub, role: staticEntry.role };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    rejected401++;
    throw new HttpError(401, "UNAUTHORIZED", "Invalid JWT token.");
  }

  const [hdrB64, payloadB64, sigB64] = parts;
  const expectedSig = createHmac("sha256", AUTH_SECRET)
    .update(`${hdrB64}.${payloadB64}`)
    .digest("base64url");

  const sigBuf = Buffer.from(sigB64, "utf8");
  const expBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    rejected401++;
    throw new HttpError(401, "UNAUTHORIZED", "Invalid JWT signature.");
  }

  try {
    const hdr = JSON.parse(
      Buffer.from(hdrB64, "base64url").toString("utf8"),
    ) as {
      alg?: string;
    };
    if (hdr.alg !== "HS256") {
      rejected401++;
      throw new HttpError(401, "UNAUTHORIZED", "Invalid JWT algorithm.");
    }
    const claims = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as { sub?: unknown; role?: unknown; exp?: unknown };
    if (
      typeof claims.exp === "number" &&
      claims.exp < Math.floor(Date.now() / 1000)
    ) {
      rejected401++;
      throw new HttpError(401, "UNAUTHORIZED", "Expired JWT token.");
    }
    if (
      typeof claims.sub !== "string" || !claims.sub || !isValidRole(claims.role)
    ) {
      rejected401++;
      throw new HttpError(401, "UNAUTHORIZED", "Malformed JWT claims.");
    }
    return { token, sub: claims.sub, role: claims.role };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    rejected401++;
    throw new HttpError(401, "UNAUTHORIZED", "Invalid JWT payload.");
  }
}

function requireRoles(allowed: Wave2Role[]): AuthPrincipal {
  const req = currentRequest() as APICallMeta | undefined;
  const token = extractBearerToken(getHeader(req?.headers, "authorization"));
  const principal = verifyToken(token);
  if (!allowed.includes(principal.role)) {
    rejected403++;
    throw new HttpError(403, "FORBIDDEN", "Insufficient role permissions.");
  }
  authorizedRequests++;
  return principal;
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const publicPing = api(
  { expose: true, method: "GET", path: "/public/ping" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const issue = api(
  { expose: true, method: "POST", path: "/auth/issue" },
  async (params: {
    sub?: string;
    role?: string;
  }): Promise<{ token: string; sub: string; role: Wave2Role }> => {
    const sub = typeof params.sub === "string" && params.sub.trim().length > 0
      ? params.sub.trim()
      : "";
    if (!sub || !isValidRole(params.role)) {
      throw new HttpError(
        400,
        "VALIDATION_ERROR",
        "sub must be non-empty and role must be reader|writer|admin.",
      );
    }

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 3600;
    const payloadB64 = Buffer.from(
      JSON.stringify({ sub, role: params.role, iat, exp }),
      "utf8",
    ).toString("base64url");
    const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
    const sig = createHmac("sha256", AUTH_SECRET)
      .update(signingInput)
      .digest("base64url");

    return {
      token: `${signingInput}.${sig}`,
      sub,
      role: params.role,
    };
  },
);

export const protectedChirps = api(
  { expose: true, method: "GET", path: "/protected/chirps" },
  async (): Promise<{
    principal: string;
    role: string;
    items: Array<{ id: number; text: string }>;
  }> => {
    const principal = requireRoles(["reader", "writer", "admin"]);
    return {
      principal: principal.sub,
      role: principal.role,
      items: [{ id: 1, text: "Chirp 1" }],
    };
  },
);

export const protectedAdmin = api(
  { expose: true, method: "GET", path: "/protected/admin" },
  async (): Promise<{ principal: string; role: string; ok: boolean }> => {
    const principal = requireRoles(["admin"]);
    return {
      principal: principal.sub,
      role: "admin",
      ok: true,
    };
  },
);

export const protectedStream = api.raw(
  { expose: true, method: "GET", path: "/protected/stream" },
  (req: IncomingMessage, resp: ServerResponse): void => {
    let token = extractBearerToken(
      Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization,
    );
    if (!token) {
      const url = req.url ?? "";
      const qIdx = url.indexOf("?");
      if (qIdx !== -1) {
        const qTok = new URLSearchParams(url.slice(qIdx + 1)).get("token");
        if (qTok && qTok.trim().length > 0) {
          token = qTok.trim();
        }
      }
    }

    let principal: AuthPrincipal;
    try {
      principal = verifyToken(token);
      authorizedRequests++;
    } catch {
      resp.writeHead(401, { "Content-Type": "application/json" });
      resp.end(JSON.stringify({ code: "UNAUTHORIZED" }));
      return;
    }

    req.socket?.setNoDelay(true);
    req.socket?.setTimeout(0);
    resp.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    resp.flushHeaders?.();
    resp.write(": connected\n\n");

    const tok = principal.token;
    const client: SseClient = {
      token: tok,
      resp,
      closed: false,
      close: () => {
        if (client.closed) return;
        client.closed = true;
        allClients.delete(client);
        const set = byToken.get(tok);
        if (set) {
          set.delete(client);
          if (set.size === 0) {
            byToken.delete(tok);
          }
        }
        try {
          resp.end();
        } catch {
          // ignore
        }
      },
    };

    req.on("close", client.close);
    resp.on("close", client.close);

    if (!revokedTokens.has(tok)) {
      allClients.add(client);
      let set = byToken.get(tok);
      if (!set) {
        set = new Set<SseClient>();
        byToken.set(tok, set);
      }
      set.add(client);
    } else {
      client.close();
    }
  },
);

export const protectedPublish = api(
  { expose: true, method: "POST", path: "/protected/publish" },
  async (params: { text?: string }): Promise<{ ok: boolean; seq: number }> => {
    requireRoles(["writer", "admin"]);
    const text = typeof params.text === "string" && params.text.length > 0
      ? params.text
      : "event";
    const nextSeq = ++seq;
    const frameBuf = Buffer.from(
      `id: ${nextSeq}\ndata: ${JSON.stringify({ seq: nextSeq, text })}\n\n`,
      "utf8",
    );
    for (const client of allClients) {
      if (!client.closed) {
        try {
          client.resp.write(frameBuf);
        } catch {
          client.close();
        }
      }
    }
    return { ok: true, seq: nextSeq };
  },
);

export const revoke = api(
  { expose: true, method: "POST", path: "/auth/revoke" },
  async (params: { token?: string }): Promise<{ revoked: boolean }> => {
    const token = typeof params.token === "string" ? params.token.trim() : "";
    if (token) {
      revokedTokens.add(token);
      const set = byToken.get(token);
      if (set) {
        for (const client of Array.from(set)) {
          client.close();
        }
      }
    }
    return { revoked: true };
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<{
    authorizedRequests: number;
    rejected401: number;
    rejected403: number;
    activeStreams: number;
    revokedCount: number;
  }> => {
    return {
      authorizedRequests,
      rejected401,
      rejected403,
      activeStreams: allClients.size,
      revokedCount: revokedTokens.size,
    };
  },
);

if (process.env.WAVE2_RUNTIME === "1" && isMainThread) {
  const pingBuf = Buffer.from(": keepalive\n\n", "utf8");
  keepaliveTimer = setInterval(() => {
    for (const client of allClients) {
      if (!client.closed) {
        try {
          client.resp.write(pingBuf);
        } catch {
          client.close();
        }
      }
    }
  }, 20_000);
  keepaliveTimer.unref();

  const stop = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    for (const c of Array.from(allClients)) {
      c.close();
    }
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
