/**
 * NetScript S6 Chirp Ingest Webhook Definition (`@netscript/plugin-triggers-core`).
 */

import { defineWebhook, enqueueJob } from '@netscript/plugin-triggers-core/builders';
import type { JobDefinition } from '@netscript/plugin-workers-core';

const ingestChirpJob = {
  id: 'workers-plugin-health-check' as JobDefinition<'workers-plugin-health-check'>['id'],
  name: 'Process Chirp Webhook',
  topic: 'default',
} satisfies JobDefinition<'workers-plugin-health-check'>;

export const chirpIngestWebhook = defineWebhook(
  (event) =>
    Promise.resolve([
      enqueueJob(ingestChirpJob, {
        payload: { deliveryId: event.idempotencyKey, body: event.payload.body },
        idempotencyKey: event.idempotencyKey,
        priority: 70,
      }),
    ]),
  {
    id: 'chirp-ingest-webhook',
    path: 'webhooks/ingest',
    verifier: 'hmac-sha256',
    secretEnv: 'WEBHOOK_SECRET',
    description: 'Verifies HMAC-SHA256 signature, timestamp window, and delivery idempotency.',
    tags: ['webhook', 's6', 'verified'],
  },
);

export default chirpIngestWebhook;
