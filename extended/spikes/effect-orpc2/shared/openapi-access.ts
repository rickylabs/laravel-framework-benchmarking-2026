import {
  getOpenAPIMeta,
  type OpenAPIDocument,
  type OpenAPIV3_2,
  type OpenAPIVersion,
} from '@orpc/openapi';
import {
  type AnyRouter,
  type RouterContract,
  walkProcedureContractsSync,
} from '@orpc/server';
import type { AccessPolicyMeta } from './auth-core.ts';
import { getAccessMeta } from './orpc-meta.ts';

const OPENAPI_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;

/**
 * Projects NetScript `accessMeta` security & `x-netscript-roles` onto an oRPC v2 OpenAPI spec.
 */
export function projectAccessMetaToOpenApi<TVersion extends OpenAPIVersion = '3.2.0'>(
  spec: OpenAPIDocument<TVersion>,
  router: AnyRouter | RouterContract,
): OpenAPIDocument<TVersion> {
  const byRoute = new Map<string, AccessPolicyMeta>();
  const byOpId = new Map<string, AccessPolicyMeta>();

  walkProcedureContractsSync(router, (contract, path) => {
    const access = getAccessMeta(contract);
    if (!access) return;
    const meta = getOpenAPIMeta(contract);
    const method = (meta?.method ?? 'POST').toLowerCase();
    const routePath = meta?.path ?? `/${path.join('/')}`;
    const opId = meta?.spec && typeof meta.spec === 'object' && meta.spec.operationId
      ? meta.spec.operationId
      : path.join('.');
    byRoute.set(`${method} ${routePath}`, access);
    byOpId.set(opId, access);
  });

  let needsBearer = false;
  const paths = spec.paths as Record<string, OpenAPIV3_2.PathItemObject | undefined> | undefined;
  for (const [pathKey, pathItem] of Object.entries(paths ?? {})) {
    if (!pathItem) continue;
    for (const method of OPENAPI_METHODS) {
      const op = pathItem[method] as
        | (OpenAPIV3_2.OperationObject & { 'x-netscript-roles'?: readonly string[] })
        | undefined;
      if (!op) continue;
      const access = (op.operationId ? byOpId.get(op.operationId) : undefined) ??
        byRoute.get(`${method} ${pathKey}`);
      if (!access) continue;
      if (access.authentication === 'none') {
        op.security = [];
      } else {
        op.security = [{ bearerAuth: [] }];
        if (access.roles?.length) {
          op['x-netscript-roles'] = [...access.roles];
        }
        needsBearer = true;
      }
    }
  }

  if (needsBearer) {
    const components = (spec.components ??= {}) as {
      securitySchemes?: Record<string, unknown>;
    };
    components.securitySchemes = {
      ...components.securitySchemes,
      bearerAuth: components.securitySchemes?.bearerAuth ?? {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    };
  }
  return spec;
}
