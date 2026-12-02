import { HmacSha256WebhookVerifier } from '@netscript/plugin-triggers-core/adapters';
import chirpIngestWebhook from '../../../triggers/chirp-webhook.ts';

export interface WebhookVerifyOutcome {
  readonly status: 200 | 202 | 401;
  readonly body: Record<string, unknown>;
}

const SHA256_PREFIX_RE = /^sha256=[0-9a-f]{64}$/;

export function createS6WebhookProcessor(secret: string) {
  const verifier = new HmacSha256WebhookVerifier({
    secret,
    signatureHeader: 'x-signature-256',
    idempotencyHeader: 'x-delivery-id',
  });
  const seenDeliveries = new Set<string>();
  let handledCount = 0;

  return {
    get handledCount(): number {
      return handledCount;
    },
    async handleIngest(request: Request): Promise<WebhookVerifyOutcome> {
      const signature = request.headers.get('x-signature-256')?.trim() ?? '';
      if (!SHA256_PREFIX_RE.test(signature)) {
        return {
          status: 401,
          body: { code: 'UNAUTHORIZED', message: 'Missing or invalid X-Signature-256 header' },
        };
      }

      const rawTs = request.headers.get('x-timestamp')?.trim() ?? '';
      if (!/^\d+$/.test(rawTs)) {
        return {
          status: 401,
          body: { code: 'UNAUTHORIZED', message: 'Missing or invalid X-Timestamp header' },
        };
      }
      const tsSec = Number.parseInt(rawTs, 10);
      const nowSec = Math.floor(Date.now() / 1000);
      if (Math.abs(nowSec - tsSec) > 60) {
        return {
          status: 401,
          body: { code: 'UNAUTHORIZED', message: 'Stale X-Timestamp outside 60s window' },
        };
      }

      const rawBody = new Uint8Array(await request.arrayBuffer());
      const verifyResult = await verifier.verify({
        body: rawBody,
        headers: request.headers,
      });
      if (!verifyResult.ok) {
        return {
          status: 401,
          body: {
            code: 'UNAUTHORIZED',
            message: `Webhook verification failed: ${verifyResult.reason}`,
          },
        };
      }

      const deliveryId = verifyResult.idempotencyKey?.trim() ?? '';
      if (!deliveryId) {
        return {
          status: 401,
          body: { code: 'UNAUTHORIZED', message: 'Missing X-Delivery-Id header' },
        };
      }

      if (seenDeliveries.has(deliveryId)) {
        return {
          status: 200,
          body: { accepted: true, deliveryId, duplicate: true },
        };
      }
      seenDeliveries.add(deliveryId);
      handledCount += 1;

      let parsedBody: unknown = null;
      try {
        parsedBody = JSON.parse(new TextDecoder().decode(rawBody));
      } catch {
        parsedBody = new TextDecoder().decode(rawBody);
      }

      const now = new Date();
      await chirpIngestWebhook.handler(
        {
          id: deliveryId,
          triggerId: chirpIngestWebhook.id,
          kind: 'webhook',
          status: 'pending',
          attempt: 1,
          idempotencyKey: deliveryId,
          detectedAt: now,
          updatedAt: now,
          payload: {
            method: 'POST',
            path: '/webhooks/ingest',
            headers: Object.fromEntries(request.headers.entries()),
            body: parsedBody,
          },
        } as unknown as Parameters<typeof chirpIngestWebhook.handler>[0],
        {} as Parameters<typeof chirpIngestWebhook.handler>[1],
      );

      return {
        status: 202,
        body: { accepted: true, deliveryId, duplicate: false },
      };
    },
  };
}
