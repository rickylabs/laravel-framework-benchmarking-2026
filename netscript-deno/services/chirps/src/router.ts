/**
 * Chirper service router composition.
 *
 * Exposes `v1.chirps` so `@netscript/sdk` clients (`/api/rpc/v1/chirps/*`) and
 * OpenAPI REST endpoints (`/api/v1/chirps`, `/api/v1/chirps/{id}`) align on one router.
 *
 * @module
 */

import { type ChirpsRepository, createChirpsApplication } from './application/chirps.ts';
import { createChirpsV1 } from './routers/v1.ts';

/** Create the Chirper oRPC router backed by the given repository. */
export function createRouter(repository: ChirpsRepository) {
  const application = createChirpsApplication(repository);
  return {
    v1: {
      chirps: createChirpsV1(application),
    },
  };
}

export type Router = ReturnType<typeof createRouter>;
