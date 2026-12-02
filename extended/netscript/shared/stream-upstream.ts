/**
 * Reactive @netscript/kv watch() to Durable Streams v1 SSE origin adapter.
 *
 * Publishes chirp events to Deno KV, observes mutations with DenoKvAdapter.watch(),
 * and streams validated `data` + `control` SSE frames consumed by RFC 0009
 * `bindStreamProxy` / `createNetScriptStreamProxy`.
 *
 * @module
 */

import type { DenoKvAdapter, KvKey } from '@netscript/kv';

/** Live chirp broadcast payload stored in Deno KV and delivered over SSE. */
export interface LiveChirpBroadcast {
  readonly seq: number;
  readonly publishedAtMs: number;
  readonly chirpId: number;
  readonly text: string;
  readonly authorId: number;
  readonly username: string;
  readonly traceparent: string;
}

interface Subscriber {
  readonly id: number;
  readonly push: (frame: string) => void;
  readonly close: () => void;
}

/** Canonical Deno KV key watched for live chirp broadcasts. */
export const LIVE_CHIRP_KV_KEY: KvKey = ['chirper', 'feed', 'latest'];

const DEFAULT_TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

/** Encode one Durable Streams v1 `data` + `control` SSE delivery unit. */
export function encodeDurableStreamSseUnit(event: LiveChirpBroadcast): string {
  const dataPayload = JSON.stringify([
    {
      type: 'chirps',
      key: `chirp:${event.chirpId}:${event.seq}`,
      headers: {
        operation: 'insert',
        correlationId: `seq-${event.seq}`,
        traceparent: event.traceparent || DEFAULT_TRACEPARENT,
      },
      value: event,
    },
  ]);
  const controlPayload = JSON.stringify({
    streamNextOffset: String(event.seq),
    upToDate: true,
  });
  return `event: data\ndata: ${dataPayload}\n\nevent: control\ndata: ${controlPayload}\n\n`;
}

/**
 * Bridges a single `@netscript/kv` reactive `watch()` stream into a multi-subscriber
 * Durable Streams v1 SSE origin fetch handler compatible with `bindStreamProxy`.
 */
export class KvStreamHub {
  private readonly subscribers = new Map<number, Subscriber>();
  private readonly controller = new AbortController();
  private readonly encoder = new TextEncoder();
  private nextSubscriberId = 1;
  private pumpTask: Promise<void> | null = null;
  private latestOffset = '0';
  private closed = false;

  constructor(
    private readonly kv: DenoKvAdapter,
    private readonly watchKey: KvKey = LIVE_CHIRP_KV_KEY,
  ) {}

  /** Start the single `@netscript/kv` reactive watch pump and wait until subscribed. */
  async start(): Promise<void> {
    if (this.pumpTask) return;
    const stream = this.kv.watch<LiveChirpBroadcast>([this.watchKey], {
      initial: true,
      signal: this.controller.signal,
    });

    this.pumpTask = (async () => {
      try {
        for await (const events of stream) {
          for (const event of events) {
            if (event.initial || event.type !== 'set' || !event.value) continue;
            this.latestOffset = String(event.value.seq);
            const encoded = encodeDurableStreamSseUnit(event.value);
            for (const subscriber of this.subscribers.values()) {
              subscriber.push(encoded);
            }
          }
        }
      } catch (error) {
        if (!this.controller.signal.aborted) {
          throw error;
        }
      }
    })();

    if (stream.ready) {
      await stream.ready;
    }
  }

  /** Publish a chirp event to Deno KV, waking the reactive watch stream. */
  async publish(event: LiveChirpBroadcast): Promise<void> {
    await this.kv.set(this.watchKey, event);
  }

  /** Number of active downstream SSE connections attached to the origin. */
  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Upstream `fetch` implementation injected into `bindStreamProxy({ fetch })`. */
  createUpstreamFetch(): typeof fetch {
    return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);
      const signal = init?.signal ?? request.signal;

      const subscriberId = this.nextSubscriberId++;
      let closed = false;

      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          const cleanup = () => {
            if (closed) return;
            closed = true;
            this.subscribers.delete(subscriberId);
            try {
              controller.close();
            } catch {
              // stream already closed
            }
          };

          this.subscribers.set(subscriberId, {
            id: subscriberId,
            push: (frame: string) => {
              if (closed) return;
              try {
                controller.enqueue(this.encoder.encode(frame));
              } catch {
                cleanup();
              }
            },
            close: cleanup,
          });

          // Initial caught-up control frame per Durable Streams SSE protocol.
          const initControl = JSON.stringify({
            streamNextOffset: this.latestOffset,
            upToDate: true,
          });
          controller.enqueue(
            this.encoder.encode(`event: control\ndata: ${initControl}\n\n`),
          );

          if (signal.aborted) {
            cleanup();
          } else {
            signal.addEventListener('abort', cleanup, { once: true });
          }
        },
        cancel: () => {
          closed = true;
          this.subscribers.delete(subscriberId);
        },
      });

      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
          },
        }),
      );
    };
  }

  /** Stop the KV watch stream and close all active subscribers. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    for (const subscriber of [...this.subscribers.values()]) {
      subscriber.close();
    }
    if (this.pumpTask) {
      await this.pumpTask.catch(() => {});
    }
  }
}
