import '@orpc/effect/extensions/effect';
import '@orpc/effect/extensions/schema';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/client';
import { EffectSchemaToJsonSchemaConverter, type WithEffectContext } from '@orpc/effect';
import { OpenAPIGenerator } from '@orpc/openapi';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { OpenAPIReferenceHandlerPlugin } from '@orpc/openapi/plugins';
import { implement } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import type { StandardHandlerInterceptor } from '@orpc/server/standard';
import { buildEffectOtlpLayer } from '../shared/telemetry.ts';
import { S10ContractEffect } from './contracts-effect.ts';

export interface StageB1S10App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export async function createStageB1S10App(options?: {
  readonly otelEnabled?: boolean;
  readonly otelEndpoint?: string;
  readonly serviceName?: string;
}): Promise<StageB1S10App> {
  const otelEnabled = options?.otelEnabled ?? (Deno.env.get('OTEL_ENABLED') === '1');
  const otelEndpoint = options?.otelEndpoint ??
    (Deno.env.get('OTEL_EXPORTER_OTLP_ENDPOINT') || 'http://otel-collector:4318');
  const serviceName = options?.serviceName ??
    (Deno.env.get('SERVICE_NAME') || 'spike-stage-b1-s10');

  let validatedCount = 0;
  let rejectedCount = 0;

  const impl = implement(S10ContractEffect).$context<WithEffectContext<never>>();

  const router = impl.router({
    up: impl.up.effect(function* () {
      return { ok: true };
    }),
    echoValidate: impl.echoValidate.effect(function* (_opts, input) {
      const result = yield* Effect.sync(() => {
        let checksum = 0;
        for (let i = 0; i < input.items.length; i += 1) {
          const item = input.items[i];
          checksum += item.id + item.metrics.likes;
        }
        validatedCount += 1;
        return {
          ok: true as const,
          count: input.items.length,
          checksum,
          data: input,
        };
      }).pipe(
        Effect.withSpan('orpc.echo.validate', {
          attributes: {
            'echo.request_id': input.requestId,
            'echo.item_count': input.items.length,
          },
        }),
      );
      return result;
    }),
    stats: impl.stats.effect(function* () {
      return {
        validatedCount,
        rejectedCount,
        otelEnabled,
      };
    }),
  });

  const openApiGenerator = new OpenAPIGenerator({
    converters: [new EffectSchemaToJsonSchemaConverter({ cache: true })],
  });
  let cachedSpec: Awaited<ReturnType<typeof openApiGenerator.generate>> | undefined;
  const getOpenApiSpec = async () => {
    if (!cachedSpec) {
      cachedSpec = await openApiGenerator.generate(router, {
        base: { info: { title: 'Stage B1 @orpc/effect S10 API', version: '1.0.0' } },
      });
    }
    return cachedSpec;
  };

  const countErrorsInterceptor: StandardHandlerInterceptor<WithEffectContext<never>> = async (
    { next },
  ) => {
    try {
      return await next();
    } catch (err) {
      if (
        err instanceof ORPCError &&
        (err.code === 'BAD_REQUEST' || err.code === 'UNPROCESSABLE_CONTENT')
      ) {
        rejectedCount += 1;
      }
      throw err;
    }
  };

  const openApiHandler = new OpenAPIHandler(router, {
    errorStatuses: COMMON_ERROR_STATUSES,
    interceptors: [countErrorsInterceptor],
    plugins: [
      new OpenAPIReferenceHandlerPlugin({
        specPath: '/api/openapi.json',
        docsPath: '/api/docs',
        spec: () => getOpenApiSpec(),
      }),
    ],
  });

  const rpcHandler = new RPCHandler(router, {
    errorStatuses: COMMON_ERROR_STATUSES,
    interceptors: [countErrorsInterceptor],
  });

  const RoutesLayer = Layer.mergeAll(
    HttpRouter.add(
      '*',
      '/api/rpc/*',
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const effectCtx = yield* Effect.context<never>();
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          rpcHandler.handle(webReq, {
            prefix: '/api/rpc',
            context: { 'effect/context': effectCtx },
          })
        );
        if (matched) return HttpServerResponse.raw(response, { status: response.status });
        return HttpServerResponse.text('Not Found', { status: 404 });
      }),
    ),
    HttpRouter.add(
      '*',
      '/*',
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const effectCtx = yield* Effect.context<never>();
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          openApiHandler.handle(webReq, {
            context: { 'effect/context': effectCtx },
          })
        );
        if (matched) return HttpServerResponse.raw(response, { status: response.status });
        return HttpServerResponse.text('Not Found', { status: 404 });
      }),
    ),
  );

  const OtlpLayer = buildEffectOtlpLayer({
    enabled: otelEnabled,
    endpoint: otelEndpoint,
    serviceName,
  });

  const AppLayer = RoutesLayer.pipe(
    Layer.provideMerge(HttpServer.layerServices),
    Layer.provideMerge(OtlpLayer),
  );

  const { handler, dispose, ready } = HttpRouter.toWebHandler(AppLayer, {
    disableLogger: true,
  });
  await ready();

  return { handler, dispose };
}
