import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/client';
import { OpenAPIGenerator } from '@orpc/openapi';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { OpenAPIReferenceHandlerPlugin } from '@orpc/openapi/plugins';
import { implement } from '@orpc/server';
import type { StandardHandlerInterceptor } from '@orpc/server/standard';
import { RPCHandler } from '@orpc/server/fetch';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { S10Contract } from '../shared/contracts-zod.ts';
import { buildEffectOtlpLayer } from '../shared/telemetry.ts';

export interface StageAS10App {
  readonly handler: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export async function createStageAS10App(options?: {
  readonly otelEnabled?: boolean;
  readonly otelEndpoint?: string;
  readonly serviceName?: string;
}): Promise<StageAS10App> {
  const otelEnabled = options?.otelEnabled ?? (Deno.env.get('OTEL_ENABLED') === '1');
  const otelEndpoint = options?.otelEndpoint ??
    (Deno.env.get('OTEL_EXPORTER_OTLP_ENDPOINT') || 'http://otel-collector:4318');
  const serviceName = options?.serviceName ??
    (Deno.env.get('SERVICE_NAME') || 'spike-stage-a-s10');

  let validatedCount = 0;
  let rejectedCount = 0;

  const impl = implement(S10Contract);

  const router = impl.router({
    up: impl.up.handler(() => ({ ok: true })),
    echoValidate: impl.echoValidate.handler(({ input }) => {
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
    }),
    stats: impl.stats.handler(() => ({
      validatedCount,
      rejectedCount,
      otelEnabled,
    })),
  });

  const openApiGenerator = new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  });
  let cachedSpec: Awaited<ReturnType<typeof openApiGenerator.generate>> | undefined;
  const getOpenApiSpec = async () => {
    if (!cachedSpec) {
      cachedSpec = await openApiGenerator.generate(router, {
        base: { info: { title: 'Stage A S10 Validation API', version: '1.0.0' } },
      });
    }
    return cachedSpec;
  };

  const countErrorsInterceptor: StandardHandlerInterceptor<Record<never, never>> = async (
    { next },
  ) => {
    try {
      return await next();
    } catch (err) {
      if (err instanceof ORPCError && (err.code === 'BAD_REQUEST' || err.code === 'UNPROCESSABLE_CONTENT')) {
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
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          rpcHandler.handle(webReq, { prefix: '/api/rpc', context: {} })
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
        const webReq = req.source as Request;
        const { matched, response } = yield* Effect.promise(() =>
          openApiHandler.handle(webReq, { context: {} })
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
