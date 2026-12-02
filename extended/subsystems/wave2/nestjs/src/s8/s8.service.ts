import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";

export type Wave2Role = "reader" | "writer" | "admin";

export interface AuthPrincipal {
  token: string;
  sub: string;
  role: Wave2Role;
}

interface SseClient {
  token: string;
  res: Response;
  closed: boolean;
  close: () => void;
}

const JWT_HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: "HS256", typ: "JWT" }),
  "utf8",
).toString("base64url");

function isValidRole(val: unknown): val is Wave2Role {
  return val === "reader" || val === "writer" || val === "admin";
}

function extractToken(req: Request, allowQuery: boolean): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim().length > 0) {
      return m[1].trim();
    }
  }
  if (
    allowQuery && typeof req.query?.token === "string" &&
    req.query.token.trim().length > 0
  ) {
    return req.query.token.trim();
  }
  return null;
}

@Injectable()
export class S8Service implements OnModuleInit, OnModuleDestroy {
  private readonly authSecret = process.env.AUTH_SECRET ||
    "wave2-s8-benchmark-secret";
  private readonly staticTokens = new Map<
    string,
    { sub: string; role: Wave2Role }
  >([
    [process.env.READER_TOKEN || "tok-reader", {
      sub: "usr-reader",
      role: "reader",
    }],
    [process.env.WRITER_TOKEN || "tok-writer", {
      sub: "usr-writer",
      role: "writer",
    }],
    [process.env.ADMIN_TOKEN || "tok-admin", {
      sub: "usr-admin",
      role: "admin",
    }],
  ]);

  private readonly revokedTokens = new Set<string>();
  private readonly allClients = new Set<SseClient>();
  private readonly byToken = new Map<string, Set<SseClient>>();
  private keepaliveTimer: NodeJS.Timeout | null = null;

  private authorizedRequests = 0;
  private rejected401 = 0;
  private rejected403 = 0;
  private seq = 0;

  onModuleInit(): void {
    const pingBuf = Buffer.from(": keepalive\n\n", "utf8");
    this.keepaliveTimer = setInterval(() => {
      for (const c of this.allClients) {
        if (!c.closed) {
          try {
            c.res.write(pingBuf);
          } catch {
            c.close();
          }
        }
      }
    }, 20_000);
    this.keepaliveTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const c of Array.from(this.allClients)) {
      c.close();
    }
  }

  issueJwt(body: { sub?: unknown; role?: unknown }): {
    token: string;
    sub: string;
    role: Wave2Role;
  } {
    const sub = typeof body.sub === "string" && body.sub.trim().length > 0
      ? body.sub.trim()
      : "";
    if (!sub || !isValidRole(body.role)) {
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "sub must be non-empty and role must be reader|writer|admin.",
      });
    }

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 3600;
    const payloadB64 = Buffer.from(
      JSON.stringify({ sub, role: body.role, iat, exp }),
      "utf8",
    ).toString("base64url");
    const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
    const sig = createHmac("sha256", this.authSecret)
      .update(signingInput)
      .digest("base64url");

    return {
      token: `${signingInput}.${sig}`,
      sub,
      role: body.role,
    };
  }

  private verifyToken(token: string | null): AuthPrincipal {
    if (!token || this.revokedTokens.has(token)) {
      this.rejected401++;
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }

    const staticEntry = this.staticTokens.get(token);
    if (staticEntry) {
      return { token, sub: staticEntry.sub, role: staticEntry.role };
    }

    const parts = token.split(".");
    if (parts.length !== 3) {
      this.rejected401++;
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }

    const [hdrB64, payloadB64, sigB64] = parts;
    const expectedSig = createHmac("sha256", this.authSecret)
      .update(`${hdrB64}.${payloadB64}`)
      .digest("base64url");

    const sigBuf = Buffer.from(sigB64, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (
      sigBuf.length !== expectedBuf.length ||
      !timingSafeEqual(sigBuf, expectedBuf)
    ) {
      this.rejected401++;
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }

    try {
      const hdr = JSON.parse(
        Buffer.from(hdrB64, "base64url").toString("utf8"),
      ) as {
        alg?: string;
      };
      if (hdr.alg !== "HS256") {
        this.rejected401++;
        throw new UnauthorizedException({ code: "UNAUTHORIZED" });
      }
      const claims = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      ) as { sub?: unknown; role?: unknown; exp?: unknown };
      if (
        typeof claims.exp === "number" &&
        claims.exp < Math.floor(Date.now() / 1000)
      ) {
        this.rejected401++;
        throw new UnauthorizedException({ code: "UNAUTHORIZED" });
      }
      if (
        typeof claims.sub !== "string" || !claims.sub ||
        !isValidRole(claims.role)
      ) {
        this.rejected401++;
        throw new UnauthorizedException({ code: "UNAUTHORIZED" });
      }
      return { token, sub: claims.sub, role: claims.role };
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      this.rejected401++;
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }
  }

  authenticateAndAuthorize(
    req: Request,
    allowedRoles: Wave2Role[],
    allowQuery = false,
  ): AuthPrincipal {
    const token = extractToken(req, allowQuery);
    const principal = this.verifyToken(token);
    if (!allowedRoles.includes(principal.role)) {
      this.rejected403++;
      throw new ForbiddenException({ code: "FORBIDDEN" });
    }
    this.authorizedRequests++;
    return principal;
  }

  handleStream(req: Request, res: Response): void {
    let principal: AuthPrincipal;
    try {
      principal = this.authenticateAndAuthorize(
        req,
        ["reader", "writer", "admin"],
        true,
      );
    } catch {
      res.status(401).json({ code: "UNAUTHORIZED" });
      return;
    }

    req.socket?.setNoDelay(true);
    req.socket?.setTimeout(0);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");

    let destroyTimer: NodeJS.Timeout | null = null;
    const token = principal.token;
    const client: SseClient = {
      token,
      res,
      closed: false,
      close: () => {
        if (client.closed) return;
        client.closed = true;
        this.allClients.delete(client);
        const set = this.byToken.get(token);
        if (set) {
          set.delete(client);
          if (set.size === 0) {
            this.byToken.delete(token);
          }
        }
        try {
          res.end();
        } catch {
          // ignore
        }
        destroyTimer = setTimeout(() => {
          try {
            res.socket?.destroy();
          } catch {
            // ignore
          }
        }, 150);
        destroyTimer.unref();
      },
    };

    const cleanup = () => {
      if (destroyTimer) {
        clearTimeout(destroyTimer);
        destroyTimer = null;
      }
      if (!client.closed) {
        client.closed = true;
        this.allClients.delete(client);
        const set = this.byToken.get(token);
        if (set) {
          set.delete(client);
          if (set.size === 0) {
            this.byToken.delete(token);
          }
        }
      }
    };

    req.on("close", cleanup);
    res.on("close", cleanup);

    if (!this.revokedTokens.has(token)) {
      this.allClients.add(client);
      let set = this.byToken.get(token);
      if (!set) {
        set = new Set<SseClient>();
        this.byToken.set(token, set);
      }
      set.add(client);
    } else {
      client.close();
    }
  }

  publishEvent(req: Request, textRaw: unknown): { ok: true; seq: number } {
    this.authenticateAndAuthorize(req, ["writer", "admin"]);
    const text = typeof textRaw === "string" && textRaw.length > 0
      ? textRaw
      : "event";
    const seq = ++this.seq;
    const frameBuf = Buffer.from(
      `id: ${seq}\ndata: ${JSON.stringify({ seq, text })}\n\n`,
      "utf8",
    );
    for (const client of this.allClients) {
      if (!client.closed) {
        try {
          client.res.write(frameBuf);
        } catch {
          client.close();
        }
      }
    }
    return { ok: true, seq };
  }

  revokeToken(tokenRaw: unknown): { revoked: true } {
    const token = typeof tokenRaw === "string" ? tokenRaw.trim() : "";
    if (token) {
      this.revokedTokens.add(token);
      const set = this.byToken.get(token);
      if (set) {
        for (const client of Array.from(set)) {
          client.close();
        }
      }
    }
    return { revoked: true };
  }

  getStats(): {
    authorizedRequests: number;
    rejected401: number;
    rejected403: number;
    activeStreams: number;
    revokedCount: number;
  } {
    return {
      authorizedRequests: this.authorizedRequests,
      rejected401: this.rejected401,
      rejected403: this.rejected403,
      activeStreams: this.allClients.size,
      revokedCount: this.revokedTokens.size,
    };
  }
}
