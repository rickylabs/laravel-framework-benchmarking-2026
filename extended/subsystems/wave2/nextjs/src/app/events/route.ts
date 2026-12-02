import type { NextRequest } from "next/server";
import { addEventSubscriber } from "@/lib/events-bus";

export const dynamic = "force-dynamic";

const encoder = new TextEncoder();

export function GET(req: NextRequest): Response {
  let unsubscribe: (() => void) | null = null;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));

      unsubscribe = addEventSubscriber((chunk) => {
        if (closed) return;
        controller.enqueue(chunk);
      });

      keepalive = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          closed = true;
          if (keepalive) clearInterval(keepalive);
          unsubscribe?.();
        }
      }, 20_000);

      req.signal.addEventListener(
        "abort",
        () => {
          closed = true;
          if (keepalive) {
            clearInterval(keepalive);
            keepalive = null;
          }
          unsubscribe?.();
          unsubscribe = null;
          try {
            controller.close();
          } catch {
            // ignore already closed
          }
        },
        { once: true },
      );
    },
    cancel() {
      closed = true;
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = null;
      }
      unsubscribe?.();
      unsubscribe = null;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "Content-Encoding": "identity",
      "X-Accel-Buffering": "no",
    },
  });
}
