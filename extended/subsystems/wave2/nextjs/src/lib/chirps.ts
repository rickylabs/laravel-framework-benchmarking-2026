export interface SeededChirp {
  id: number;
  text: string;
  authorId: number;
  author: string;
}

const TOTAL_CHIRPS = 50;
const TOTAL_AUTHORS = 10;

export const SEEDED_CHIRPS: readonly SeededChirp[] = Array.from(
  { length: TOTAL_CHIRPS },
  (_, idx) => {
    const id = idx + 1;
    const authorId = 1 + ((id - 1) % TOTAL_AUTHORS);
    return {
      id,
      text: `Chirp ${id}`,
      authorId,
      author: `author${authorId}`,
    };
  },
);

export function getChirpById(id: number): SeededChirp | null {
  if (!Number.isSafeInteger(id) || id < 1 || id > SEEDED_CHIRPS.length) {
    return null;
  }
  return SEEDED_CHIRPS[id - 1];
}
