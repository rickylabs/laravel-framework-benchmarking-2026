import type { IncomingMessage, ServerResponse } from "node:http";
import type { Redis } from "ioredis";
import { authenticateBearer, HttpError } from "../shared/auth.js";
import { createRedisSubscriber } from "../shared/redis.js";
import type { ChirpDTO } from "../shared/types.js";
import { cacheRevokedTokenLocally, db, isTokenRevoked } from "./db.js";

interface ActiveSseClient {
  tokenHash: string;
  flush: () => Promise<void>;
  close: () => void;
}

interface StreamEventRow {
  seq: number | bigint | string;
  event_type: string;
  payload: ChirpDTO | string;
}

const activeClients = new Set<ActiveSseClient>();
let subscriber: Redis | null = null;
let backupTimer: NodeJS.Timeout | null = null;
let sseStarted = false;

export function notifyLocalSseClients(): void {
  for (const client of activeClients) {
    void client.flush();
  }
}

export function revokeLocalSseClients(tokenHash: string): void {
  cacheRevokedTokenLocally(tokenHash);
  for (const client of activeClients) {
    if (client.tokenHash === tokenHash) {
      client.close();
    }
  }
}

export async function startSseCoordinator(): Promise<void> {
  if (sseStarted) {
    return;
  }
  sseStarted = true;

  try {
    subscriber = await createRedisSubscriber({
      onStreamEvent: () => {
        notifyLocalSseClients();
      },
      onTokenRevoked: (tokenHash) => {
        revokeLocalSseClients(tokenHash);
      },
    });
  } catch {
    // Backup poll handles notifications if Redis pubsub fails temporarily.
  }

  backupTimer = setInterval(() => {
    if (activeClients.size === 0) {
      return;
    }
    for (const client of activeClients) {
      void isTokenRevoked(client.tokenHash).then((revoked) => {
        if (revoked) {
          client.close();
        } else {
          void client.flush();
        }
      });
    }
  }, 100);
  backupTimer.unref();
}

export async function stopSseCoordinator(): Promise<void> {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
  for (const client of Array.from(activeClients)) {
    client.close();
  }
  if (subscriber) {
    await subscriber.quit().catch(() => {});
    subscriber = null;
  }
}

function parseAfterOffset(req: IncomingMessage): number | null {
  const lastEventId = req.headers["last-event-id"];
  const rawHeader = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId;
  if (rawHeader !== undefined) {
    const parsed = Number.parseInt(rawHeader.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }

  const reqUrl = req.url ?? "";
  const qIdx = reqUrl.indexOf("?");
  if (qIdx !== -1) {
    const search = new URLSearchParams(reqUrl.slice(qIdx + 1));
    const afterParam = search.get("after");
    if (afterParam !== null) {
      const parsed = Number.parseInt(afterParam.trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }

  return null;
}

export async function handleSseStream(
  req: IncomingMessage,
  resp: ServerResponse,
): Promise<void> {
  let tokenHash = "";
  try {
    const auth = await authenticateBearer(req.headers.authorization, isTokenRevoked);
    tokenHash = auth.tokenHash;
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 401;
    const code = err instanceof HttpError ? err.code : "UNAUTHORIZED";
    const message = err instanceof Error ? err.message : "Unauthorized";
    resp.writeHead(status, { "Content-Type": "application/json" });
    resp.end(JSON.stringify({ code, message }));
    return;
  }

  const afterOffset = parseAfterOffset(req);
  let lastSentSeq = 0;
  if (afterOffset !== null) {
    lastSentSeq = afterOffset;
  } else {
    const maxRow = await db.queryRow<{ max_seq: string | number | bigint }>`
      SELECT COALESCE(MAX(seq), 0) AS max_seq FROM stream_events
    `;
    lastSentSeq = Number(maxRow?.max_seq ?? 0);
  }

  resp.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  resp.flushHeaders?.();
  resp.write(": connected\n\n");

  let closed = false;
  let flushing = false;
  let pendingFlush = false;

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(keepalive);
    activeClients.delete(client);
    try {
      resp.end();
    } catch {
      // ignore socket close errors
    }
  };

  const flush = async (): Promise<void> => {
    if (closed) {
      return;
    }
    if (flushing) {
      pendingFlush = true;
      return;
    }
    flushing = true;
    try {
      if (await isTokenRevoked(tokenHash)) {
        close();
        return;
      }
      do {
        pendingFlush = false;
        const rows = await db.queryAll<StreamEventRow>`
          SELECT seq, event_type, payload
          FROM stream_events
          WHERE seq > ${lastSentSeq}
            AND txid < pg_snapshot_xmin(pg_current_snapshot())
          ORDER BY seq ASC
          LIMIT 200
        `;
        for (const row of rows) {
          if (closed) {
            break;
          }
          const seq = Number(row.seq);
          if (seq <= lastSentSeq) {
            continue;
          }
          const jsonStr = typeof row.payload === "string"
            ? row.payload
            : JSON.stringify(row.payload);
          resp.write(`id: ${seq}\nevent: ${row.event_type}\ndata: ${jsonStr}\n\n`);
          lastSentSeq = seq;
        }
      } while (pendingFlush && !closed);
    } catch {
      // Transient DB errors will retry on next notification or backup poll.
    } finally {
      flushing = false;
    }
  };

  const keepalive = setInterval(() => {
    if (!closed) {
      try {
        resp.write(": keepalive\n\n");
      } catch {
        close();
      }
    }
  }, 15_000);
  keepalive.unref();

  const client: ActiveSseClient = { tokenHash, flush, close };
  activeClients.add(client);

  req.on("close", close);
  resp.on("close", close);

  await flush();
}
