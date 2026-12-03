import { defineHandler } from "nitro/h3";
import { SEEDED_CHIRPS } from "@app/lib/chirps.ts";

export default defineHandler((event) => {
  const url = new URL(event.req.url);
  const authorIdRaw = url.searchParams.get("authorId");
  if (authorIdRaw) {
    const authorId = Number(authorIdRaw);
    return {
      authorId,
      items: SEEDED_CHIRPS.filter((c) => c.author === `author${authorId}`),
    };
  }
  return { chirps: SEEDED_CHIRPS };
});
