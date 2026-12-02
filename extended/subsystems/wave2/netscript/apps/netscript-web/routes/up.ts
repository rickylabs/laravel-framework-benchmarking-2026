import { define } from '@app/utils.ts';

export const handler = define.handlers({
  GET() {
    return Response.json({ ok: true }, { status: 200 });
  },
});
