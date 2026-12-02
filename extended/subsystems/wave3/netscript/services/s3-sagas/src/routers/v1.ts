/** Thin s3-sagas contract bindings for v1. */
import { notFound } from '@netscript/contracts';
import type { ServiceHandlerContext } from '@netscript/service';
import { v1 } from '@wave3-chirper/contracts';
import type { S3SagasApplication } from '../application/s-3-sagas.ts';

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

export function createS3SagasV1(application: S3SagasApplication) {
  return {
    session: v1.s3Sagas.$context<ServiceHandlerContext>().session
      .handler(({ context }) => ({ authenticated: Boolean(context.principal) })),
    list: v1.s3Sagas.list.handler(({ input }) => application.list(input)),
    updateStatus: v1.s3Sagas.$context<ServiceHandlerContext>().updateStatus.handler(
      async ({ input, errors, context }) => {
        const record = await application.updateStatus(input, actor(context));
        if (!record) {
          notFound({
            errors,
            resourceId: input.id,
            message: `s3-sagas record ${input.id} not found`,
          });
        }
        return record;
      },
    ),
  };
}
