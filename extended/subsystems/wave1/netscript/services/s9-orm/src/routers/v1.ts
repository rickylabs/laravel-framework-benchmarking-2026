/** Thin s9-orm contract bindings for v1. */
import { notFound } from '@netscript/contracts';
import type { ServiceHandlerContext } from '@netscript/service';
import { v1 } from '@wave1-chirper/contracts';
import type { S9OrmApplication } from '../application/s-9-orm.ts';

/** Only verified identity claims may name an event actor. */
function actor(context: ServiceHandlerContext) {
  const principal = context.principal;
  if (!principal) return { name: 'Anonymous', kind: 'anonymous' as const };
  return {
    name: typeof principal.claims.name === 'string' && principal.claims.name.trim()
      ? principal.claims.name
      : principal.subject,
    kind: 'authenticated' as const,
  };
}

export function createS9OrmV1(application: S9OrmApplication) {
  return {
    session: v1.s9Orm.$context<ServiceHandlerContext>().session
      .handler(({ context }) => ({ authenticated: Boolean(context.principal) })),
    list: v1.s9Orm.list.handler(({ input }) => application.list(input)),
    updateStatus: v1.s9Orm.$context<ServiceHandlerContext>().updateStatus.handler(
      async ({ input, errors, context }) => {
        const record = await application.updateStatus(input, actor(context));
        if (!record) {
          notFound({
            errors,
            resourceId: input.id,
            message: `s9-orm record ${input.id} not found`,
          });
        }
        return record;
      },
    ),
  };
}
