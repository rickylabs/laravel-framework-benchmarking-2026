import type { openNativeLib } from './ffi-wrapper.ts';

const enc = new TextEncoder();
const CONNECTED_FRAME = enc.encode(': connected\n\n');
const CONNECTED_CHUNK = enc.encode('d\r\n: connected\n\n\r\n');
const CHUNK_TERMINATOR = enc.encode('0\r\n\r\n');
const JSON_CLOSE_HEADERS = {
  'content-type': 'application/json',
  connection: 'close',
} as const;
const JSON_HEADERS = { 'content-type': 'application/json' } as const;

export interface SseHubStats {
  subscribers: number;
  published: number;
  lastSeq: number;
  revokedCount: number;
}

function extractToken(url: URL, authHeader: string | null): string | null {
  const q = url.searchParams.get('token')?.trim();
  if (q) return q;
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader);
  return m?.[1]?.trim() || null;
}

function parseAfter(lastEventId: string | null, url: URL): number | null {
  const raw = lastEventId ?? url.searchParams.get('after');
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export async function startSseServer(
  impl: string,
  port: number,
  native: ReturnType<typeof openNativeLib> | null,
): Promise<() => Promise<void>> {
  const maxBuffer = 10_000;

  if (impl === 'rust-ffi-hub') {
    if (!native) throw new Error('Native library required for rust-ffi-hub');
    const upstreamPort = port + 1;
    const ctrlServer = Deno.serve(
      { port: upstreamPort, hostname: '127.0.0.1', onListen: () => {} },
      async (req) => {
        const url = new URL(req.url);
        if (req.method === 'GET' && url.pathname === '/up') {
          return new Response('{"ok":true,"mode":"rust-ffi-hub"}', {
            status: 200,
            headers: JSON_CLOSE_HEADERS,
          });
        }
        if (req.method === 'GET' && url.pathname === '/stats') {
          return new Response(JSON.stringify(native.sseHubStats()), {
            status: 200,
            headers: JSON_CLOSE_HEADERS,
          });
        }
        if (req.method === 'POST' && url.pathname === '/publish') {
          const body = (await req.json().catch(() => ({}))) as {
            count?: number;
            payload?: unknown;
          };
          const count = Math.max(1, Math.min(100_000, Math.trunc(Number(body.count ?? 1))));
          const res = native.sseHubPublish(count, body.payload ?? {});
          return new Response(JSON.stringify(res), {
            status: 200,
            headers: JSON_CLOSE_HEADERS,
          });
        }
        if (req.method === 'POST' && url.pathname === '/revoke') {
          const body = (await req.json().catch(() => ({}))) as { token?: string };
          if (!body.token) {
            return new Response('{"error":"missing token"}', {
              status: 400,
              headers: JSON_CLOSE_HEADERS,
            });
          }
          native.sseHubRevoke(body.token);
          return new Response('{"ok":true}', { status: 200, headers: JSON_CLOSE_HEADERS });
        }
        return new Response('{"error":"not_found"}', { status: 404, headers: JSON_CLOSE_HEADERS });
      },
    );

    const rc = native.sseHubStart(port, upstreamPort, maxBuffer, 2);
    if (rc <= 0) {
      await ctrlServer.shutdown();
      throw new Error(`sseHubStart failed with code ${rc}`);
    }
    return async () => {
      native.sseHubStop();
      await ctrlServer.shutdown();
    };
  }

  // Shared state for pure-ts-stream & pure-ts-rawtcp
  let lastSeq = 0;
  let publishedTotal = 0;
  let subscriberCount = 0;
  const revokedTokens = new Set<string>();
  const ring: Array<{ seq: number; bytes: Uint8Array } | undefined> = new Array(maxBuffer);

  if (impl === 'pure-ts-stream') {
    interface StreamSub {
      token: string;
      push: (b: Uint8Array) => void;
      close: () => void;
    }
    const subsByToken = new Map<string, Set<StreamSub>>();

    const pushEvent = (payload: unknown): number => {
      const seq = ++lastSeq;
      publishedTotal++;
      const bytes = enc.encode(`id: ${seq}\ndata: ${JSON.stringify({ seq, payload })}\n\n`);
      ring[seq % maxBuffer] = { seq, bytes };
      for (const set of subsByToken.values()) {
        for (const sub of set) sub.push(bytes);
      }
      return seq;
    };

    const server = Deno.serve({ port, hostname: '0.0.0.0', onListen: () => {} }, async (req) => {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/up') {
        return new Response('{"ok":true,"mode":"pure-ts-stream"}', {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      if (req.method === 'GET' && url.pathname === '/stats') {
        return new Response(
          JSON.stringify({
            subscribers: subscriberCount,
            published: publishedTotal,
            lastSeq,
            revokedCount: revokedTokens.size,
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      if (req.method === 'POST' && url.pathname === '/publish') {
        const body = (await req.json().catch(() => ({}))) as { count?: number; payload?: unknown };
        const count = Math.max(1, Math.min(100_000, Math.trunc(Number(body.count ?? 1))));
        const firstSeq = lastSeq + 1;
        let last = firstSeq;
        for (let i = 0; i < count; i++) last = pushEvent(body.payload ?? {});
        return new Response(JSON.stringify({ published: count, firstSeq, lastSeq: last }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      if (req.method === 'POST' && url.pathname === '/revoke') {
        const body = (await req.json().catch(() => ({}))) as { token?: string };
        const tok = body.token?.trim();
        if (!tok) return new Response('{"error":"missing"}', { status: 400, headers: JSON_HEADERS });
        revokedTokens.add(tok);
        const set = subsByToken.get(tok);
        if (set) {
          subsByToken.delete(tok);
          for (const sub of set) {
            subscriberCount = Math.max(0, subscriberCount - 1);
            sub.close();
          }
        }
        return new Response('{"ok":true}', { status: 200, headers: JSON_HEADERS });
      }
      if (req.method === 'GET' && url.pathname === '/stream') {
        const tok = extractToken(url, req.headers.get('authorization'));
        if (!tok || revokedTokens.has(tok)) {
          return new Response('{"code":"UNAUTHORIZED"}', { status: 401, headers: JSON_HEADERS });
        }
        const after = parseAfter(req.headers.get('last-event-id'), url);
        let closed = false;
        let activeSub: StreamSub | null = null;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(CONNECTED_FRAME);
            if (after !== null && lastSeq > after) {
              const startSeq = Math.max(Math.max(1, lastSeq - maxBuffer + 1), after + 1);
              for (let s = startSeq; s <= lastSeq; s++) {
                const slot = ring[s % maxBuffer];
                if (slot && slot.seq === s) controller.enqueue(slot.bytes);
              }
            }
            const sub: StreamSub = {
              token: tok,
              push(chunk) {
                if (closed) return;
                try {
                  controller.enqueue(chunk);
                } catch {
                  sub.close();
                }
              },
              close() {
                if (closed) return;
                closed = true;
                if (activeSub) {
                  const set = subsByToken.get(tok);
                  if (set?.delete(activeSub)) {
                    subscriberCount = Math.max(0, subscriberCount - 1);
                    if (set.size === 0) subsByToken.delete(tok);
                  }
                  activeSub = null;
                }
                try {
                  controller.close();
                } catch {
                  // closed
                }
              },
            };
            activeSub = sub;
            let set = subsByToken.get(tok);
            if (!set) {
              set = new Set();
              subsByToken.set(tok, set);
            }
            set.add(sub);
            subscriberCount++;
          },
          cancel() {
            activeSub?.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
          },
        });
      }
      return new Response('{"error":"not_found"}', { status: 404, headers: JSON_HEADERS });
    });
    return async () => {
      await server.shutdown();
    };
  }

  if (impl === 'pure-ts-rawtcp') {
    // Raw Deno.listen TCP SSE bypassing Web ReadableStream/Response allocations per socket!
    interface TcpSub {
      token: string;
      conn: Deno.TcpConn;
      closed: boolean;
      writing: boolean;
      queue: Uint8Array[];
      close: () => void;
    }
    const subsByToken = new Map<string, Set<TcpSub>>();
    const SSE_HEADER_BYTES = enc.encode(
      'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\nX-Accel-Buffering: no\r\n\r\nd\r\n: connected\n\n\r\n',
    );
    const UNAUTH_BYTES = enc.encode(
      'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 23\r\nConnection: close\r\n\r\n{"code":"UNAUTHORIZED"}',
    );
    const NOT_FOUND_BYTES = enc.encode(
      'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );

    const writeAll = async (conn: Deno.TcpConn, data: Uint8Array) => {
      let off = 0;
      while (off < data.byteLength) {
        off += await conn.write(data.subarray(off));
      }
    };

    const flushSub = async (sub: TcpSub) => {
      if (sub.writing || sub.closed) return;
      sub.writing = true;
      try {
        while (!sub.closed && sub.queue.length > 0) {
          const chunk = sub.queue.shift()!;
          await writeAll(sub.conn, chunk);
        }
      } catch {
        sub.close();
      } finally {
        sub.writing = false;
      }
    };

    const pushChunkSub = (sub: TcpSub, chunk: Uint8Array) => {
      if (sub.closed) return;
      if (sub.queue.length > 128) sub.queue.shift();
      sub.queue.push(chunk);
      if (!sub.writing) void flushSub(sub);
    };

    const pushEvent = (payload: unknown): number => {
      const seq = ++lastSeq;
      publishedTotal++;
      const frameStr = `id: ${seq}\ndata: ${JSON.stringify({ seq, payload })}\n\n`;
      const frameLen = enc.encode(frameStr).byteLength;
      const chunkBytes = enc.encode(`${frameLen.toString(16)}\r\n${frameStr}\r\n`);
      ring[seq % maxBuffer] = { seq, bytes: chunkBytes };
      for (const set of subsByToken.values()) {
        for (const sub of set) pushChunkSub(sub, chunkBytes);
      }
      return seq;
    };

    const sendJsonClose = async (conn: Deno.TcpConn, status: number, jsonStr: string) => {
      const bodyBytes = enc.encode(jsonStr);
      const statusText = status === 200 ? 'OK' : 'Bad Request';
      const hdr = enc.encode(
        `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes.byteLength}\r\nConnection: close\r\n\r\n`,
      );
      await writeAll(conn, hdr);
      await writeAll(conn, bodyBytes);
      try {
        conn.close();
      } catch {
        // ignore
      }
    };

    const listener = Deno.listen({ port, hostname: '0.0.0.0' });
    let running = true;

    const SHARED_DRAIN_BUF = new Uint8Array(64);

    const readHttpRequest = async (conn: Deno.TcpConn) => {
      const buf = new Uint8Array(8192);
      let filled = 0;
      let hdrEnd = -1;
      while (filled < buf.length) {
        const n = await conn.read(buf.subarray(filled));
        if (n === null) return null;
        filled += n;
        const headText = new TextDecoder().decode(buf.subarray(0, filled));
        const idx = headText.indexOf('\r\n\r\n');
        if (idx !== -1) {
          hdrEnd = enc.encode(headText.slice(0, idx)).byteLength + 4;
          break;
        }
      }
      if (hdrEnd === -1) return null;
      const headStr = new TextDecoder().decode(buf.subarray(0, hdrEnd - 4));
      const lines = headStr.split('\r\n');
      const [method, target = '/'] = (lines[0] ?? '').split(' ');
      const url = new URL(`http://localhost${target}`);
      let authHdr: string | null = null;
      let lastEventId: string | null = null;
      let contentLen = 0;
      for (let i = 1; i < lines.length; i++) {
        const col = lines[i].indexOf(':');
        if (col <= 0) continue;
        const k = lines[i].slice(0, col).trim().toLowerCase();
        const v = lines[i].slice(col + 1).trim();
        if (k === 'authorization') authHdr = v;
        else if (k === 'last-event-id') lastEventId = v;
        else if (k === 'content-length') contentLen = Number.parseInt(v, 10) || 0;
      }

      let bodyStr = '';
      if (contentLen > 0) {
        const bodyBuf = new Uint8Array(contentLen);
        const already = Math.min(contentLen, filled - hdrEnd);
        bodyBuf.set(buf.subarray(hdrEnd, hdrEnd + already), 0);
        let off = already;
        while (off < contentLen) {
          const n = await conn.read(bodyBuf.subarray(off));
          if (n === null) break;
          off += n;
        }
        bodyStr = new TextDecoder().decode(bodyBuf.subarray(0, off));
      }
      return { method, url, authHdr, lastEventId, bodyStr };
    };

    const handleConn = async (conn: Deno.TcpConn) => {
      try {
        conn.setNoDelay(true);
        const reqInfo = await readHttpRequest(conn);
        if (!reqInfo) {
          conn.close();
          return;
        }
        const { method, url, authHdr, lastEventId, bodyStr } = reqInfo;

        if (method === 'GET' && url.pathname === '/up') {
          await sendJsonClose(conn, 200, '{"ok":true,"mode":"pure-ts-rawtcp"}');
          return;
        }
        if (method === 'GET' && url.pathname === '/stats') {
          await sendJsonClose(
            conn,
            200,
            JSON.stringify({
              subscribers: subscriberCount,
              published: publishedTotal,
              lastSeq,
              revokedCount: revokedTokens.size,
            }),
          );
          return;
        }
        if (method === 'POST' && url.pathname === '/publish') {
          const parsed = (bodyStr ? JSON.parse(bodyStr) : {}) as {
            count?: number;
            payload?: unknown;
          };
          const count = Math.max(1, Math.min(100_000, Math.trunc(Number(parsed.count ?? 1))));
          const firstSeq = lastSeq + 1;
          let last = firstSeq;
          for (let i = 0; i < count; i++) last = pushEvent(parsed.payload ?? {});
          await sendJsonClose(
            conn,
            200,
            JSON.stringify({ published: count, firstSeq, lastSeq: last }),
          );
          return;
        }
        if (method === 'POST' && url.pathname === '/revoke') {
          const parsed = (bodyStr ? JSON.parse(bodyStr) : {}) as { token?: string };
          const tok = parsed.token?.trim();
          if (!tok) {
            await sendJsonClose(conn, 400, '{"error":"missing"}');
            return;
          }
          revokedTokens.add(tok);
          const set = subsByToken.get(tok);
          if (set) {
            subsByToken.delete(tok);
            for (const sub of set) {
              subscriberCount = Math.max(0, subscriberCount - 1);
              sub.close();
            }
          }
          await sendJsonClose(conn, 200, '{"ok":true}');
          return;
        }
        if (method === 'GET' && url.pathname === '/stream') {
          const tok = extractToken(url, authHdr);
          if (!tok || revokedTokens.has(tok)) {
            await writeAll(conn, UNAUTH_BYTES);
            conn.close();
            return;
          }
          await writeAll(conn, SSE_HEADER_BYTES);
          const after = parseAfter(lastEventId, url);
          if (after !== null && lastSeq > after) {
            const startSeq = Math.max(Math.max(1, lastSeq - maxBuffer + 1), after + 1);
            for (let s = startSeq; s <= lastSeq; s++) {
              const slot = ring[s % maxBuffer];
              if (slot && slot.seq === s) await writeAll(conn, slot.bytes);
            }
          }
          const sub: TcpSub = {
            token: tok,
            conn,
            closed: false,
            writing: false,
            queue: [],
            close() {
              if (sub.closed) return;
              sub.closed = true;
              const set = subsByToken.get(tok);
              if (set?.delete(sub)) {
                subscriberCount = Math.max(0, subscriberCount - 1);
                if (set.size === 0) subsByToken.delete(tok);
              }
              if (!sub.writing) {
                writeAll(conn, CHUNK_TERMINATOR).catch(() => {}).finally(() => {
                  try {
                    conn.close();
                  } catch {
                    // ignore
                  }
                });
              } else {
                try {
                  conn.close();
                } catch {
                  // ignore
                }
              }
            },
          };
          if (revokedTokens.has(tok)) {
            conn.close();
            return;
          }
          let set = subsByToken.get(tok);
          if (!set) {
            set = new Set();
            subsByToken.set(tok, set);
          }
          set.add(sub);
          subscriberCount++;
          // Detect client EOF cleanly without allocating a per-socket read buffer
          while (!sub.closed) {
            const n = await conn.read(SHARED_DRAIN_BUF).catch(() => null);
            if (n === null) break;
          }
          sub.close();
          return;
        }
        await writeAll(conn, NOT_FOUND_BYTES);
        conn.close();
      } catch {
        try {
          conn.close();
        } catch {
          // ignore
        }
      }
    };

    void (async () => {
      while (running) {
        try {
          const conn = await listener.accept();
          void handleConn(conn);
        } catch {
          break;
        }
      }
    })();

    return async () => {
      running = false;
      listener.close();
    };
  }

  throw new Error(`Unknown S7 IMPL: ${impl}`);
}
