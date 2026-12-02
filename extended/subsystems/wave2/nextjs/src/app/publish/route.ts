import { publishEvent } from "@/lib/events-bus";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  let body: { text?: unknown; author?: unknown } = {};
  try {
    body = (await req.json()) as { text?: unknown; author?: unknown };
  } catch {
    body = {};
  }

  const text = typeof body.text === "string" && body.text.trim().length > 0
    ? body.text.trim()
    : "Live chirp update";
  const author =
    typeof body.author === "string" && body.author.trim().length > 0
      ? body.author.trim()
      : "author1";

  const seq = publishEvent(text, author);
  return Response.json({ ok: true, seq });
}
