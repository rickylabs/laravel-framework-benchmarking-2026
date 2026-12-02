import type { NextRequest } from "next/server";
import { SEEDED_CHIRPS } from "@/lib/chirps";

export const dynamic = "force-dynamic";

const encoder = new TextEncoder();

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function parseDelayMs(raw: string | null): number {
  const fromQuery = raw !== null ? Number(raw) : NaN;
  if (Number.isFinite(fromQuery) && fromQuery >= 0) {
    return Math.min(fromQuery, 10_000);
  }
  const fromEnv = Number(process.env.DEFER_DELAY_MS ?? "150");
  return Number.isFinite(fromEnv) && fromEnv >= 0
    ? Math.min(fromEnv, 10_000)
    : 150;
}

export function GET(req: NextRequest): Response {
  const delayMs = parseDelayMs(req.nextUrl.searchParams.get("delayMs"));

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const shell =
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Streaming Feed - Chirper</title><meta name="description" content="Progressive chunked HTML streaming benchmark"></head><body><main><div data-testid="stream-shell"><h1>Streaming Chirp Activity</h1><p>Initial shell streamed before deferred activity.</p></div>`;
      controller.enqueue(encoder.encode(shell));

      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      const items = SEEDED_CHIRPS.slice(0, 10)
        .map(
          (c) => `<li>${escapeHtml(c.text)} by ${escapeHtml(c.author)}</li>`,
        )
        .join("");
      const deferred =
        `<section data-testid="deferred-activity"><h2>Recent Activity</h2><ul>${items}</ul></section></main></body></html>`;
      controller.enqueue(encoder.encode(deferred));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Content-Encoding": "identity",
      "X-Accel-Buffering": "no",
    },
  });
}
