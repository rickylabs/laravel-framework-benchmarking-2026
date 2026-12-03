import { serverFetch } from "nitro";
import { defineHandler } from "nitro/h3";

export default defineHandler(async (event) => {
  const url = new URL(event.req.url);
  const authorId = Number(url.searchParams.get("authorId") ?? "1");
  const headers: Record<string, string> = {};
  const auth = event.req.headers.get("authorization");
  const tp = event.req.headers.get("traceparent");
  if (auth) headers.authorization = auth;
  if (tp) headers.traceparent = tp;

  const [feedRes, statsRes, unreadRes] = await Promise.all([
    serverFetch(`/api/chirps?authorId=${authorId}`, { headers }),
    serverFetch(`/api/author/${authorId}/stats`, { headers }),
    serverFetch(`/api/notifications/unread?authorId=${authorId}`, { headers }),
  ]);
  const [feed, authorStats, unread] = await Promise.all([
    feedRes.json(),
    statsRes.json(),
    unreadRes.json(),
  ]);
  return {
    authorId,
    mode: "nitro-serverFetch-in-process",
    authorStats,
    feed: feed.items,
    unreadCount: unread.unreadCount,
  };
});
