/** Thin s7-streams contract bindings for v1. */
import { notFound } from '@netscript/contracts';
import type { ServiceHandlerContext } from '@netscript/service';
import { v1 } from '@wave1-chirper/contracts';
import type { S7StreamsApplication } from '../application/s-7-streams.ts';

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

export function createS7StreamsV1(application: S7StreamsApplication) {
  return {
    session: v1.s7Streams.$context<ServiceHandlerContext>().session
      .handler(({ context }) => ({ authenticated: Boolean(context.principal) })),
    list: v1.s7Streams.list.handler(({ input }) => application.list(input)),
    updateStatus: v1.s7Streams.$context<ServiceHandlerContext>().updateStatus.handler(
      async ({ input, errors, context }) => {
        const record = await application.updateStatus(input, actor(context));
        if (!record) {
          notFound({
            errors,
            resourceId: input.id,
            message: `s7-streams record ${input.id} not found`,
          });
        }
        return record;
      },
    ),
  };
}
