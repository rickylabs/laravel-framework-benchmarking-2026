import { subscribeSseEvents } from '@app/lib/chirps.ts';
import { define } from '@app/utils.ts';

export const handler = define.handlers({
  GET(ctx) {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': connected\n\n'));
        unsubscribe = subscribeSseEvents((frame) => {
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            unsubscribe?.();
            unsubscribe = undefined;
          }
        });
        ctx.req.signal.addEventListener(
          'abort',
          () => {
            unsubscribe?.();
            unsubscribe = undefined;
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          },
          { once: true },
        );
      },
      cancel() {
        unsubscribe?.();
        unsubscribe = undefined;
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  },
});
