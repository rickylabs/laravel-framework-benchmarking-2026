import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import Redis from "ioredis";

interface SseEventRecord {
  seq: number;
  frameBuf: Buffer;
}

interface SseClient {
  token: string;
  res: Response;
  lastSentSeq: number;
  closed: boolean;
  close: () => void;
}

const K_REVOKED = "wave1:s7:revoked";
const CH_REVOKE = "wave1:s7:revoke_ch";
const CH_EVENTS = "wave1:s7:events_ch";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function extractToken(req: Request): string | null {
  const qTok = req.query?.token;
  if (typeof qTok === "string" && qTok.trim().length > 0) {
    return qTok.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim().length > 0) {
      return m[1].trim();
    }
  }
  return null;
}

function extractAfterSeq(req: Request): number | null {
  const hdr = req.headers["last-event-id"];
  const rawHdr = Array.isArray(hdr) ? hdr[0] : hdr;
  if (rawHdr !== undefined) {
    const parsed = Number.parseInt(rawHdr.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  const qAfter = req.query?.after;
  if (typeof qAfter === "string") {
    const parsed = Number.parseInt(qAfter.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

@Injectable()
export class S7Service implements OnModuleInit, OnModuleDestroy {
  private readonly maxBuffer = parsePositiveInt(
    process.env.STREAM_MAX_BUFFER,
    10_000,
  );
  private readonly redisUrl = process.env.REDIS_URL || "";
  private readonly instanceId = randomUUID();

  private redisPub: Redis | null = null;
  private redisSub: Redis | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;

  private readonly allClients = new Set<SseClient>();
  private readonly byToken = new Map<string, Set<SseClient>>();
  private readonly revokedTokens = new Set<string>();
  private buffer: SseEventRecord[] = [];
  private lastSeq = 0;
  private publishedCount = 0;

  async onModuleInit(): Promise<void> {
    if (this.redisUrl) {
      this.redisPub = new Redis(this.redisUrl, {
        maxRetriesPerRequest: 2,
        enableReadyCheck: false,
      });
      this.redisSub = new Redis(this.redisUrl, {
        maxRetriesPerRequest: 2,
        enableReadyCheck: false,
      });

      const existing = await this.redisPub.smembers(K_REVOKED).catch(() => []);
      for (const tok of existing) {
        this.revokedTokens.add(tok);
      }

      await this.redisSub.subscribe(CH_REVOKE, CH_EVENTS).catch(() => {});
      this.redisSub.on("message", (channel, message) => {
        if (channel === CH_REVOKE) {
          this.revokeLocally(message);
        } else if (channel === CH_EVENTS) {
          try {
            const parsed = JSON.parse(message) as {
              origin?: string;
              seq?: number;
              payload?: unknown;
            };
            if (parsed.origin && parsed.origin !== this.instanceId) {
              const seq = Number(parsed.seq ?? 0);
              if (seq > this.lastSeq) {
                this.lastSeq = seq;
                this.publishedCount++;
                this.deliverRecord(
                  seq,
                  Buffer.from(
                    `id: ${seq}\ndata: ${JSON.stringify({ seq, payload: parsed.payload ?? null })}\n\n`,
                    "utf8",
                  ),
                );
              }
            }
          } catch {
            // ignore malformed pubsub message
          }
        }
      });
    }

    const pingBuf = Buffer.from(": keepalive\n\n", "utf8");
    this.keepaliveTimer = setInterval(() => {
      for (const client of this.allClients) {
        if (!client.closed) {
          try {
            client.res.write(pingBuf);
          } catch {
            client.close();
          }
        }
      }
    }, 20_000);
    this.keepaliveTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const c of Array.from(this.allClients)) {
      c.close();
    }
    await Promise.allSettled([
      this.redisSub?.quit(),
      this.redisPub?.quit(),
    ]);
  }

  private deliverRecord(seq: number, frameBuf: Buffer): void {
    this.buffer.push({ seq, frameBuf });
    if (this.buffer.length > this.maxBuffer + 1024) {
      this.buffer = this.buffer.slice(-this.maxBuffer);
    }

    for (const client of this.allClients) {
      if (client.closed || seq <= client.lastSentSeq) {
        continue;
      }
      client.lastSentSeq = seq;
      try {
        client.res.write(frameBuf);
      } catch {
        client.close();
      }
    }
  }

  private revokeLocally(token: string): void {
    this.revokedTokens.add(token);
    const set = this.byToken.get(token);
    if (!set) return;
    for (const client of Array.from(set)) {
      client.close();
    }
  }

  handleStream(req: Request, res: Response): void {
    const token = extractToken(req);
    if (!token || this.revokedTokens.has(token)) {
      res.status(401).json({ code: "UNAUTHORIZED" });
      return;
    }

    const afterSeq = extractAfterSeq(req);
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
    const client: SseClient = {
      token,
      res,
      lastSentSeq: afterSeq !== null ? afterSeq : this.lastSeq,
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

    if (afterSeq !== null && this.buffer.length > 0) {
      const len = this.buffer.length;
      const windowStart = Math.max(0, len - this.maxBuffer);
      for (let i = windowStart; i < len; i++) {
        const rec = this.buffer[i];
        if (rec.seq > client.lastSentSeq && !client.closed) {
          client.lastSentSeq = rec.seq;
          try {
            res.write(rec.frameBuf);
          } catch {
            client.close();
            return;
          }
        }
      }
    }

    if (!client.closed && !this.revokedTokens.has(token)) {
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

  publish(body: { count?: unknown; payload?: unknown }): {
    published: number;
    firstSeq: number;
    lastSeq: number;
  } {
    const rawCount = Number(body?.count ?? 1);
    const count = Number.isSafeInteger(rawCount) && rawCount >= 1 ? rawCount : 1;
    const payload = body?.payload ?? null;
    const firstSeq = this.lastSeq + 1;

    for (let i = 0; i < count; i++) {
      const seq = ++this.lastSeq;
      this.publishedCount++;
      const frame = `id: ${seq}\ndata: ${JSON.stringify({ seq, payload })}\n\n`;
      const frameBuf = Buffer.from(frame, "utf8");
      this.deliverRecord(seq, frameBuf);

      if (this.redisPub && count <= 10) {
        void this.redisPub
          .publish(
            CH_EVENTS,
            JSON.stringify({ origin: this.instanceId, seq, payload }),
          )
          .catch(() => {});
      }
    }

    return {
      published: count,
      firstSeq,
      lastSeq: this.lastSeq,
    };
  }

  async revoke(tokenRaw: unknown): Promise<{ revoked: true; token: string }> {
    const token = typeof tokenRaw === "string" ? tokenRaw.trim() : "";
    if (!token) {
      return { revoked: true, token: "" };
    }
    this.revokeLocally(token);
    if (this.redisPub) {
      await Promise.all([
        this.redisPub.sadd(K_REVOKED, token),
        this.redisPub.publish(CH_REVOKE, token),
      ]).catch(() => {});
    }
    return { revoked: true, token };
  }

  getStats(): {
    subscribers: number;
    published: number;
    lastSeq: number;
    revokedCount: number;
  } {
    return {
      subscribers: this.allClients.size,
      published: this.publishedCount,
      lastSeq: this.lastSeq,
      revokedCount: this.revokedTokens.size,
    };
  }
}
