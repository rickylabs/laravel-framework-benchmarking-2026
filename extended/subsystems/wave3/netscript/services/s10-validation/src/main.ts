import { configureLogging } from '@netscript/logger';
import { typeboxSchema } from '@netscript/contracts/typebox';
import { createService } from '@netscript/service';
import { type EchoValidateInput, EchoValidateInputSchema } from '@wave3-chirper/contracts';
import Type from 'typebox';
import { initS10Telemetry } from './telemetry.ts';
import { createMemoryS10ValidationRepository } from './adapters/memory-s-10-validation-repository.ts';
import { createRecordActivityPublisher } from './adapters/record-activity.ts';
import { createRouter } from './router.ts';

const EchoValidateInputTypebox = typeboxSchema(
  Type.Object({
    requestId: Type.String({ minLength: 1 }),
    author: Type.Object({
      id: Type.Integer({ minimum: 1 }),
      username: Type.String({ minLength: 1 }),
      verified: Type.Boolean(),
    }),
    items: Type.Array(
      Type.Object({
        id: Type.Integer({ minimum: 1 }),
        text: Type.String({ minLength: 1, maxLength: 1000 }),
        tags: Type.Array(Type.String()),
        metrics: Type.Object({
          likes: Type.Integer({ minimum: 0 }),
          reposts: Type.Integer({ minimum: 0 }),
        }),
        nested: Type.Object({
          region: Type.Union([
            Type.Literal('us'),
            Type.Literal('eu'),
            Type.Literal('apac'),
          ]),
          flags: Type.Array(Type.Boolean()),
        }),
      }),
      { minItems: 1, maxItems: 5000 },
    ),
  }),
);

function resolveLogLevel(): 'debug' | 'info' | 'warning' | 'error' {
  const raw = (Deno.env.get('LOG_LEVEL') ??
    (Deno.env.get('APP_ENV') === 'production' ? 'warning' : 'info')).toLowerCase();
  if (raw === 'warn') return 'warning';
  if (raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error') {
    return raw;
  }
  return 'warning';
}

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: 'text' });

  const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
  const otelEnabled = Deno.env.get('OTEL_ENABLED') === '1';
  const otelEndpoint = Deno.env.get('OTEL_EXPORTER_OTLP_ENDPOINT') || 'http://otel-collector:4318';
  const serviceName = Deno.env.get('SERVICE_NAME') || 'wave3-s10-netscript';
  const validatorEngine = (Deno.env.get('VALIDATOR_ENGINE') ?? 'zod').trim().toLowerCase();
  const useTypebox = validatorEngine === 'typebox';

  const telemetry = await initS10Telemetry({
    enabled: otelEnabled,
    endpoint: otelEndpoint,
    serviceName,
  });

  let validatedCount = 0;
  let rejectedCount = 0;

  const baseRouter = createRouter(
    createMemoryS10ValidationRepository(),
    createRecordActivityPublisher(),
  );

  const app = createService(baseRouter, { name: serviceName, version: '1.0.0' })
    .withHealth()
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('post', '/echo/validate', async (c) => {
      return await telemetry.runValidationSpan(
        c.req.raw.headers,
        c.req.header('x-request-id'),
        async () => {
          let rawBody: unknown;
          try {
            rawBody = await c.req.json();
          } catch {
            rejectedCount += 1;
            return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
          }

          const parsed = useTypebox
            ? EchoValidateInputTypebox.safeParse(rawBody)
            : EchoValidateInputSchema.safeParse(rawBody);
          if (!parsed.success) {
            rejectedCount += 1;
            const errObj = parsed.error as {
              readonly issues?: ReadonlyArray<{
                readonly path?: readonly PropertyKey[];
                readonly message: string;
              }>;
            };
            const msg = (errObj.issues ?? []).map((i) =>
              `${(i.path ?? []).map(String).join('.')}: ${i.message}`
            ).join('; ');
            return c.json({ code: 'VALIDATION_ERROR', message: msg || 'Validation failed' }, 400);
          }

          const data = parsed.data as EchoValidateInput;
          let checksum = 0;
          for (let i = 0; i < data.items.length; i += 1) {
            const item = data.items[i];
            checksum += item.id + item.metrics.likes;
          }

          validatedCount += 1;
          return c.json(
            {
              ok: true,
              count: data.items.length,
              checksum,
              data,
            },
            200,
          );
        },
      );
    })
    .route('get', '/stats', (c) =>
      c.json(
        {
          validatedCount,
          rejectedCount,
          otelEnabled: telemetry.enabled,
        },
        200,
      ))
    .onShutdown(async () => {
      await telemetry.shutdown();
    });

  await app.serve({ port, hostname: '0.0.0.0' });
}
