/** Thin s6-triggers contract bindings for v1. */
import { notFound } from '@netscript/contracts';
import type { ServiceHandlerContext } from '@netscript/service';
import { v1 } from '@wave3-chirper/contracts';
import type { S6TriggersApplication } from '../application/s-6-triggers.ts';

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

export function createS6TriggersV1(application: S6TriggersApplication) {
  return {
    session: v1.s6Triggers.$context<ServiceHandlerContext>().session
      .handler(({ context }) => ({ authenticated: Boolean(context.principal) })),
    list: v1.s6Triggers.list.handler(({ input }) => application.list(input)),
    updateStatus: v1.s6Triggers.$context<ServiceHandlerContext>().updateStatus.handler(
      async ({ input, errors, context }) => {
        const record = await application.updateStatus(input, actor(context));
        if (!record) {
          notFound({
            errors,
            resourceId: input.id,
            message: `s6-triggers record ${input.id} not found`,
          });
        }
        return record;
      },
    ),
  };
}
