import { getOpenAPIMeta } from '@orpc/openapi';
import type { AnyProcedure, Context } from '@orpc/server';
import type {
  StandardHandlerOptions,
  StandardHandlerPlugin,
} from '@orpc/server/standard';

export const RPC_PROTOCOL_HEADER = 'X-NetScript-RPC-Protocol';
export const RPC_PROTOCOL_V2 = 'orpc-v2';

const DEFAULT_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * RFC 0013 §4.3 contract-declared GET allow-list preserving POST/PUT/PATCH/DELETE.
 */
export function isAllowedRpcMethod(method: string, procedure: AnyProcedure): boolean {
  if (DEFAULT_WRITE_METHODS.has(method)) return true;
  if (method === 'GET') {
    const declared = getOpenAPIMeta(procedure)?.method;
    return declared === 'GET' || declared === 'HEAD';
  }
  return false;
}

/**
 * RFC 0013 §4.2 ProtocolGuardHandlerPlugin for oRPC v2 RPCHandler.
 *
 * - Runs `before: ['~cors']` so CORSHandlerPlugin wraps 426 responses.
 * - Exempts `OPTIONS` preflights.
 * - Rejects missing or non-v2 `X-NetScript-RPC-Protocol` headers with HTTP 426
 *   and wire-compatible oRPC JSON error envelope + `Vary: X-NetScript-RPC-Protocol`.
 * - Appends `Vary: X-NetScript-RPC-Protocol` on matched 200/426 RPC responses.
 */
export class ProtocolGuardHandlerPlugin<T extends Context> implements StandardHandlerPlugin<T> {
  readonly name = 'netscript-rpc-protocol-guard';
  readonly before: readonly string[] = ['~cors'];

  init(options: StandardHandlerOptions<T>): StandardHandlerOptions<T> {
    const existing = options.routingInterceptors ?? [];
    return {
      ...options,
      routingInterceptors: [
        ...existing,
        async ({ next, request }) => {
          if (request.method === 'OPTIONS') {
            return await next();
          }

          const rawHeader = request.headers['x-netscript-rpc-protocol'];
          const receivedProtocol = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

          if (receivedProtocol !== RPC_PROTOCOL_V2) {
            const isLegacyV1 = receivedProtocol === undefined || receivedProtocol === 'orpc-v1';
            const body = isLegacyV1
              ? {
                json: {
                  defined: false,
                  code: 'CLIENT_UPGRADE_REQUIRED',
                  status: 426,
                  message: 'Client RPC protocol is outdated; reload or upgrade.',
                  data: {
                    expectedProtocol: RPC_PROTOCOL_V2,
                    receivedProtocol: receivedProtocol ?? null,
                  },
                },
              }
              : {
                json: {
                  defined: false,
                  code: 'CLIENT_UPGRADE_REQUIRED',
                  message: 'Unsupported RPC protocol version; expected orpc-v2.',
                  data: {
                    expectedProtocol: RPC_PROTOCOL_V2,
                    receivedProtocol,
                  },
                },
              };

            return {
              matched: true,
              response: {
                status: 426,
                headers: {
                  'content-type': 'application/json',
                  vary: RPC_PROTOCOL_HEADER,
                },
                body,
              },
            };
          }

          const result = await next();
          if (result.matched) {
            const existingVary = result.response.headers['vary'];
            const varyList = existingVary
              ? (Array.isArray(existingVary) ? existingVary : [existingVary])
              : [];
            const hasProto = varyList.some((v) =>
              v.toLowerCase().includes('x-netscript-rpc-protocol')
            );
            const nextHeaders = hasProto ? result.response.headers : {
              ...result.response.headers,
              vary: varyList.length > 0
                ? `${varyList.join(', ')}, ${RPC_PROTOCOL_HEADER}`
                : RPC_PROTOCOL_HEADER,
            };
            return {
              matched: true,
              response: {
                ...result.response,
                headers: nextHeaders,
              },
            };
          }
          return result;
        },
      ],
    };
  }
}
