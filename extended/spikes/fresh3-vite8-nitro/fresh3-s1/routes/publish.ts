import { handler } from "./$publish.ts";
import { publishChirpEvent } from "@app/lib/chirps.ts";

export const handlers = handler({
  async POST(ctx) {
    let body: unknown;
    try {
      body = await ctx.req.json();
    } catch {
      return Response.json(
        { code: "VALIDATION_ERROR", message: "Invalid JSON body" },
        { status: 400 },
      );
    }
    const text =
      typeof (body as { text?: unknown })?.text === "string"
        ? (body as { text: string }).text
        : "";
    if (!text) {
      return Response.json(
        { code: "VALIDATION_ERROR", message: "text is required" },
        { status: 400 },
      );
    }
    const rawAuthor = (body as { author?: unknown })?.author;
    const author =
      typeof rawAuthor === "string" && rawAuthor.length > 0 ? rawAuthor : "author1";
    const event = publishChirpEvent(text, author);
    return Response.json({ ok: true, seq: event.seq }, { status: 200 });
  },
});
