/**
 * S8Auth router
 *
 * Aggregates version routers into a single router shape for the oRPC
 * server. Add new versions (`v2`, `v3`, …) alongside `v1` as the API
 * evolves; existing clients keep talking to their pinned version.
 *
 * The generated showcase keeps `health` under the service namespace because
 * the validated Step 5 contract baseline already owns that path at
 * `v1.s8Auth.health`.
 * `defineService()` also exposes a friendly GET `/` landing response with
 * links to `/api/docs`, `/api/openapi.json`, `/api/rpc/*`, and `/health`.
 *
 * @see https://orpc.unnoq.com/docs/router
 */

import { health } from './routers/health.ts';
import { createS8AuthV1 } from './routers/v1.ts';
import { createS8AuthApplication, type S8AuthRepository } from './application/s-8-auth.ts';

import type { RecordActivityPublisher } from './domain/record-activity.ts';

export function createRouter(repository: S8AuthRepository, activity?: RecordActivityPublisher) {
  const application = createS8AuthApplication(repository, activity);
  return {
    v1: {
      s8Auth: { ...createS8AuthV1(application), health },
    },
  };
}

export type Router = ReturnType<typeof createRouter>;
