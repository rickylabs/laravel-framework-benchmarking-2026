import { defineHandler } from "nitro/h3";

export default defineHandler((event) => {
  const url = new URL(event.req.url);
  const authorId = Number(url.searchParams.get("authorId") ?? "1");
  return {
    authorId,
    unreadCount: 4,
  };
});
