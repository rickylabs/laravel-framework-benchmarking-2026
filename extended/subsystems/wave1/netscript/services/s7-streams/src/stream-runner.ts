/**
 * Phase F Wave F1 Track S7 (`@netscript/plugin-streams-core`): High-Fanout Live SSE & Revocation.
 *
 * Designed for 100 / 1,000 / 2,500+ concurrent subscribers on 1 vCPU:
 *   - Uses `@netscript/plugin-streams-core` `defineStreamSchema` for collection typing
 *   - Single pre-encoded `Uint8Array` SSE frame per event broadcast across all subscribers
 *   - Token-indexed subscriber sets (`Map<string, Set<Subscriber>>`) for O(1) revocation <= 2.0s
 *   - Ring-buffered history (`STREAM_MAX_BUFFER` default 10,000) for `Last-Event-ID` / `?after=` replay
 *   - Optional `REDIS_URL` pub/sub fan-out & cross-replica token revocation.
 */

import { defineStreamSchema } from '@netscript/plugin-streams-core';
import { Redis } from 'ioredis';
import { z } from 'zod';

const StreamMessageSchema = z.object({
  seq: z.number().int().positive(),
  payload: z.unknown(),
});

const wave1StreamSchema = defineStreamSchema({
  chirps: {
    schema: StreamMessageSchema,
    type: 'chirp',
    primaryKey: 'seq',
  },
});
void wave1StreamSchema;

export const PublishInputSchema = z.object({
  count: z.number().int().min(1).max(100_000).default(1),
  payload: z.unknown().optional(),
});

export const RevokeInputSchema = z.object({
  token: z.string().min(1),
});

interface BufferedEvent {
  readonly seq: number;
  readonly bytes: Uint8Array;
}

interface Subscriber {
  readonly token: string;
  readonly push: (chunk: Uint8Array) => void;
  readonly close: () => void;
}

const encoder = new TextEncoder();
const CONNECTED_FRAME = encoder.encode(': connected\n\n');

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function extractToken(req: Request, url: URL): string | null {
  const queryToken = url.searchParams.get('token')?.trim();
  if (queryToken) return queryToken;
  const auth = req.headers.get('authorization');
  if (!auth) return null;
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const tok = m?.[1]?.trim();
  return tok && tok.length > 0 ? tok : null;
}

export async function startS7Runtime() {
  const maxBuffer = parsePositiveInt(Deno.env.get('STREAM_MAX_BUFFER'), 10_000);
  const redisUrl = Deno.env.get('REDIS_URL')?.trim();

  let lastSeq = 0;
  let publishedTotal = 0;
  let subscriberCount = 0;
  const revokedTokens = new Set<string>();
  const subscribersByToken = new Map<string, Set<Subscriber>>();
  const ring: Array<BufferedEvent | undefined> = new Array(maxBuffer);

  let redisPub: Redis | null = null;
  let redisSub: Redis | null = null;
  const REDIS_REVOKED_KEY = 'wave1:s7:revoked';
  const REDIS_REVOKED_CH = 'wave1:s7:revoke_ch';

  const closeSubscribersForToken = (token: string) => {
    const set = subscribersByToken.get(token);
    if (!set) return;
    subscribersByToken.delete(token);
    for (const sub of set) {
      subscriberCount = Math.max(0, subscriberCount - 1);
      sub.close();
    }
  };

  if (redisUrl) {
    redisPub = new Redis(redisUrl, { maxRetriesPerRequest: 3, enableReadyCheck: true });
    redisSub = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: true });
    redisSub.on('message', (channel: string, msg: string) => {
      if (channel === REDIS_REVOKED_CH && msg) {
        revokedTokens.add(msg);
        closeSubscribersForToken(msg);
      }
    });
    await redisSub.subscribe(REDIS_REVOKED_CH);
    const existingRevoked = await redisPub.smembers(REDIS_REVOKED_KEY);
    for (const tok of existingRevoked) revokedTokens.add(tok);
  }

  const pushEvent = (payload: unknown): number => {
    const seq = ++lastSeq;
    publishedTotal++;
    const line = `id: ${seq}\ndata: ${JSON.stringify({ seq, payload })}\n\n`;
    const bytes = encoder.encode(line);
    ring[seq % maxBuffer] = { seq, bytes };
    for (const subs of subscribersByToken.values()) {
      for (const sub of subs) sub.push(bytes);
    }
    return seq;
  };

  const replayMissed = (afterSeq: number): Uint8Array[] => {
    if (lastSeq <= afterSeq) return [];
    const earliestPossible = Math.max(1, lastSeq - maxBuffer + 1);
    const startSeq = Math.max(earliestPossible, afterSeq + 1);
    const frames: Uint8Array[] = [];
    for (let s = startSeq; s <= lastSeq; s++) {
      const slot = ring[s % maxBuffer];
      if (slot && slot.seq === s) frames.push(slot.bytes);
    }
    return frames;
  };

  return {
    async openStream(req: Request): Promise<Response | null> {
      const url = new URL(req.url);
      const token = extractToken(req, url);
      if (!token || revokedTokens.has(token)) return null;
      if (redisPub && await redisPub.sismember(REDIS_REVOKED_KEY, token) === 1) {
        revokedTokens.add(token);
        return null;
      }

      const resumeRaw = req.headers.get('last-event-id') ?? url.searchParams.get('after');
      const parsedAfter = resumeRaw !== null ? Number.parseInt(resumeRaw, 10) : NaN;
      const hasResume = Number.isFinite(parsedAfter) && parsedAfter >= 0;

      let closed = false;
      let activeSub: Subscriber | null = null;

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(CONNECTED_FRAME);

          if (hasResume) {
            for (const frame of replayMissed(parsedAfter)) {
              controller.enqueue(frame);
            }
          }

          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (activeSub) {
              const set = subscribersByToken.get(token);
              if (set?.delete(activeSub)) {
                subscriberCount = Math.max(0, subscriberCount - 1);
                if (set.size === 0) subscribersByToken.delete(token);
              }
              activeSub = null;
            }
            try {
              controller.close();
            } catch {
              // Already closed.
            }
          };

          const sub: Subscriber = {
            token,
            push(chunk) {
              if (closed) return;
              try {
                controller.enqueue(chunk);
              } catch {
                cleanup();
              }
            },
            close() {
              if (closed) return;
              closed = true;
              activeSub = null;
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            },
          };

          if (revokedTokens.has(token)) {
            closed = true;
            try {
              controller.close();
            } catch {
              // Ignore.
            }
            return;
          }

          activeSub = sub;
          let set = subscribersByToken.get(token);
          if (!set) {
            set = new Set();
            subscribersByToken.set(token, set);
          }
          set.add(sub);
          subscriberCount++;
        },
        cancel() {
          if (closed) return;
          closed = true;
          if (activeSub) {
            const set = subscribersByToken.get(token);
            if (set?.delete(activeSub)) {
              subscriberCount = Math.max(0, subscriberCount - 1);
              if (set.size === 0) subscribersByToken.delete(token);
            }
            activeSub = null;
          }
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        },
      });
    },

    publish(count: number, payload?: unknown) {
      const firstSeq = lastSeq + 1;
      for (let i = 0; i < count; i++) pushEvent(payload ?? { idx: i });
      return { published: count, firstSeq, lastSeq };
    },

    async revoke(rawToken: string) {
      const token = rawToken.trim();
      revokedTokens.add(token);
      closeSubscribersForToken(token);
      if (redisPub) {
        const p = redisPub.pipeline();
        p.sadd(REDIS_REVOKED_KEY, token);
        p.publish(REDIS_REVOKED_CH, token);
        await p.exec();
      }
      return { revoked: true, token };
    },

    stats() {
      return {
        subscribers: subscriberCount,
        published: publishedTotal,
        lastSeq,
        revokedCount: revokedTokens.size,
      };
    },

    async close() {
      for (const token of [...subscribersByToken.keys()]) closeSubscribersForToken(token);
      await redisSub?.quit().catch(() => redisSub?.disconnect());
      await redisPub?.quit().catch(() => redisPub?.disconnect());
    },
  };
}
