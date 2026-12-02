/**
 * S3Sagas router
 *
 * Aggregates version routers into a single router shape for the oRPC
 * server. Add new versions (`v2`, `v3`, …) alongside `v1` as the API
 * evolves; existing clients keep talking to their pinned version.
 *
 * The generated showcase keeps `health` under the service namespace because
 * the validated Step 5 contract baseline already owns that path at
 * `v1.s3Sagas.health`.
 * `defineService()` also exposes a friendly GET `/` landing response with
 * links to `/api/docs`, `/api/openapi.json`, `/api/rpc/*`, and `/health`.
 *
 * @see https://orpc.unnoq.com/docs/router
 */

import { health } from './routers/health.ts';
import { createS3SagasV1 } from './routers/v1.ts';
import { createS3SagasApplication, type S3SagasRepository } from './application/s-3-sagas.ts';

import type { RecordActivityPublisher } from './domain/record-activity.ts';

export function createRouter(repository: S3SagasRepository, activity?: RecordActivityPublisher) {
  const application = createS3SagasApplication(repository, activity);
  return {
    v1: {
      s3Sagas: { ...createS3SagasV1(application), health },
    },
  };
}

export type Router = ReturnType<typeof createRouter>;
