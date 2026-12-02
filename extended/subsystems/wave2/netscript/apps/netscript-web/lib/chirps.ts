/** Seeded Chirper dataset and in-memory SSE event broker for Track S1. @module */

export interface S1Chirp {
  readonly id: number;
  readonly text: string;
  readonly author: string;
}

export interface PublishedChirpEvent {
  readonly seq: number;
  readonly text: string;
  readonly author: string;
}

export const SEEDED_CHIRPS: readonly S1Chirp[] = Array.from({ length: 50 }, (_, index) => {
  const id = index + 1;
  const authorIndex = 1 + ((id - 1) % 10);
  return {
    id,
    text: `Chirp ${id}`,
    author: `author${authorIndex}`,
  };
});

export function getSeededChirpById(id: number): S1Chirp | undefined {
  if (!Number.isInteger(id) || id < 1 || id > SEEDED_CHIRPS.length) {
    return undefined;
  }
  return SEEDED_CHIRPS[id - 1];
}

type SseListener = (frame: string) => void;

let nextSeq = 0;
const listeners = new Set<SseListener>();

export function subscribeSseEvents(listener: SseListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishChirpEvent(text: string, author = 'author1'): PublishedChirpEvent {
  const seq = ++nextSeq;
  const payload: PublishedChirpEvent = { seq, text, author };
  const frame = `id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const listener of listeners) {
    listener(frame);
  }
  return payload;
}
