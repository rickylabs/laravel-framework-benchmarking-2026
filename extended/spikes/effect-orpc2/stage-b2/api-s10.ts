import { Layer, Effect } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiScalar,
  OpenApi,
} from 'effect/http-api';
import { buildEffectOtlpLayer } from '../shared/telemetry.ts';
import {
  EffectEchoValidateInputSchema,
  EffectEchoValidateOutputSchema,
  EffectS10StatsOutputSchema,
  EffectUpOutputSchema,
} from '../shared/schemas-effect.ts';

export const S10PureApi = HttpApi.make('pure-s10-api')
  .add(
    HttpApiGroup.make('echo').add(
      HttpApiEndpoint.get('up', '/up', {
        success: EffectUpOutputSchema,
      }),
      HttpApiEndpoint.post('validate', '/echo/validate', {
        payload: EffectEchoValidateInputSchema,
        success: EffectEchoValidateOutputSchema,
      }),
      HttpApiEndpoint.get('stats', '/stats', {
        success: EffectS10StatsOutputSchema,
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: 'Stage B2 Pure Effect HttpApi S10',
      version: '1.0.0',
    }),
  );

export interface StageB2S10App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export async function createStageB2S10App(options?: {
  readonly otelEnabled?: boolean;
  readonly otelEndpoint?: string;
  readonly serviceName?: string;
}): Promise<StageB2S10App> {
  const otelEnabled = options?.otelEnabled ?? (Deno.env.get('OTEL_ENABLED') === '1');
  const otelEndpoint = options?.otelEndpoint ??
    (Deno.env.get('OTEL_EXPORTER_OTLP_ENDPOINT') || 'http://otel-collector:4318');
  const serviceName = options?.serviceName ??
    (Deno.env.get('SERVICE_NAME') || 'spike-stage-b2-s10');

  let validatedCount = 0;
  let rejectedCount = 0;

  const EchoHandlers = HttpApiBuilder.group(
    S10PureApi,
    'echo',
    Effect.fn(function* (handlers) {
      return handlers.handleAll({
        up: () => Effect.succeed({ ok: true }),
        validate: ({ payload }) =>
          Effect.sync(() => {
            let checksum = 0;
            for (let i = 0; i < payload.items.length; i += 1) {
              const item = payload.items[i];
              checksum += item.id + item.metrics.likes;
            }
            validatedCount += 1;
            return {
              ok: true as const,
              count: payload.items.length,
              checksum,
              data: payload,
            };
          }).pipe(
            Effect.withSpan('effect.httpapi.echo.validate', {
              attributes: {
                'echo.request_id': payload.requestId,
                'echo.item_count': payload.items.length,
              },
            }),
          ),
        stats: () =>
          Effect.sync(() => ({
            validatedCount,
            rejectedCount,
            otelEnabled,
          })),
      });
    }),
  );

  const ApiRoutes = HttpApiBuilder.layer(S10PureApi, {
    openapiPath: '/api/openapi.json',
  }).pipe(Layer.provide(EchoHandlers));

  const DocsRoute = HttpApiScalar.layerCdn(S10PureApi, {
    path: '/api/docs',
  });

  const OtlpLayer = buildEffectOtlpLayer({
    enabled: otelEnabled,
    endpoint: otelEndpoint,
    serviceName,
  });

  const AppLayer = Layer.mergeAll(ApiRoutes, DocsRoute).pipe(
    Layer.provideMerge(HttpServer.layerServices),
    Layer.provideMerge(OtlpLayer),
  );

  const { handler: rawHandler, dispose, ready } = HttpRouter.toWebHandler(AppLayer, {
    disableLogger: true,
  });
  await ready();

  const handler = async (request: Request): Promise<Response> => {
    const res = await rawHandler(request);
    if (request.method === 'POST' && (res.status === 400 || res.status === 422)) {
      rejectedCount += 1;
    }
    return res;
  };

  return { handler, dispose };
}
