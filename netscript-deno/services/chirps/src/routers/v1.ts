/**
 * Thin oRPC v1 contract handler bindings for Chirper.
 *
 * @module
 */

import { notFound } from '@netscript/contracts';
import { v1 } from '@netscript-deno/contracts';
import type { ChirpsApplication } from '../application/chirps.ts';

/** Bind Chirper v1 handlers to the oRPC contract. */
export function createChirpsV1(application: ChirpsApplication) {
  return {
    list: v1.chirps.list.handler(async ({ input, errors }) => {
      const pageNumber = input?.page ?? 1;
      const page = await application.list(pageNumber);
      if (!page) {
        notFound({
          errors,
          path: ['chirps'],
          resourceId: pageNumber,
          message: `Chirps page ${pageNumber} not found`,
        });
      }
      return page;
    }),

    detail: v1.chirps.detail.handler(async ({ input, errors }) => {
      const chirp = await application.detail(input.id);
      if (!chirp) {
        notFound({
          errors,
          path: ['chirps'],
          resourceId: input.id,
          message: `Chirp ${input.id} not found`,
        });
      }
      return chirp;
    }),
  };
}
