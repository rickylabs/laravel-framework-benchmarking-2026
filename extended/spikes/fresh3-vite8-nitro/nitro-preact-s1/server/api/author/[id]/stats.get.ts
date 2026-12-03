import { defineHandler } from "nitro/h3";

export default defineHandler((event) => {
  const authorId = Number(event.context.params?.id ?? "1");
  return {
    authorId,
    username: `author${authorId}`,
    chirpCount: 20,
    followersCount: 120 + authorId * 10,
    likesTotal: 540 + authorId * 25,
  };
});
