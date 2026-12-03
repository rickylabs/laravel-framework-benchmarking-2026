import process from "node:process";
import { defineHandler } from "nitro/h3";

export default defineHandler(async (event) => {
  const url = new URL(event.req.url);
  const authorId = Number(url.searchParams.get("authorId") ?? "1");
  const origin = `http://127.0.0.1:${process.env.PORT || "8000"}`;
  const headers: Record<string, string> = {};
  const auth = event.req.headers.get("authorization");
  const tp = event.req.headers.get("traceparent");
  if (auth) headers.authorization = auth;
  if (tp) headers.traceparent = tp;

  const [feedRes, statsRes, unreadRes] = await Promise.all([
    fetch(`${origin}/api/chirps?authorId=${authorId}`, { headers }),
    fetch(`${origin}/api/author/${authorId}/stats`, { headers }),
    fetch(`${origin}/api/notifications/unread?authorId=${authorId}`, { headers }),
  ]);
  const [feed, authorStats, unread] = await Promise.all([
    feedRes.json(),
    statsRes.json(),
    unreadRes.json(),
  ]);
  return {
    authorId,
    mode: "nitro-http-loopback",
    authorStats,
    feed: feed.items,
    unreadCount: unread.unreadCount,
  };
});
