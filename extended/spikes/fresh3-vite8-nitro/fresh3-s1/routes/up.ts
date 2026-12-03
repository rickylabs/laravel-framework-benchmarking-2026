import { handler } from "./$up.ts";

export const handlers = handler({
  GET() {
    return Response.json({ ok: true }, { status: 200 });
  },
});
