/**
 * S5Workers router
 *
 * Aggregates version routers into a single router shape for the oRPC
 * server. Add new versions (`v2`, `v3`, …) alongside `v1` as the API
 * evolves; existing clients keep talking to their pinned version.
 *
 * The generated showcase keeps `health` under the service namespace because
 * the validated Step 5 contract baseline already owns that path at
 * `v1.s5Workers.health`.
 * `defineService()` also exposes a friendly GET `/` landing response with
 * links to `/api/docs`, `/api/openapi.json`, `/api/rpc/*`, and `/health`.
 *
 * @see https://orpc.unnoq.com/docs/router
 */

import { health } from './routers/health.ts';
import { createS5WorkersV1 } from './routers/v1.ts';
import { createS5WorkersApplication, type S5WorkersRepository } from './application/s-5-workers.ts';

import type { RecordActivityPublisher } from './domain/record-activity.ts';

export function createRouter(repository: S5WorkersRepository, activity?: RecordActivityPublisher) {
  const application = createS5WorkersApplication(repository, activity);
  return {
    v1: {
      s5Workers: { ...createS5WorkersV1(application), health },
    },
  };
}

export type Router = ReturnType<typeof createRouter>;
