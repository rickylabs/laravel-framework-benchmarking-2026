import { defineHandler, HTTPError } from "nitro/h3";
import { getSeededChirpById } from "@app/lib/chirps.ts";

export default defineHandler((event) => {
  const id = Number(event.context.params?.id);
  const chirp = getSeededChirpById(id);
  if (!chirp) {
    throw new HTTPError({ statusCode: 404, statusMessage: "Chirp not found" });
  }
  return chirp;
});
