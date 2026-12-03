/**
 * Phase C Chirper v1 oRPC + Zod 4 contract, matching `netscript-deno/contracts/versions/v1/chirps.contract.ts`.
 */

import { baseContract, type BaseContractRoute, notFound } from '@netscript/contracts';
import { implement, type Implementer } from '@orpc/server';
import { z } from 'zod';
import type { ChirperAuthorDto, ChirperChirpDto, ChirperPageDto, ChirperRepository } from './types.ts';

const MAX_INT32 = 2_147_483_647;

export type ChirpListInput = Readonly<{ page?: number }> | undefined;
export type ChirpIdInput = Readonly<{ id: number }>;

const PositiveIntValueSchema: z.ZodType<number, number> = z.number()
  .int()
  .min(1)
  .max(MAX_INT32);

const NonNegativeIntValueSchema: z.ZodType<number, number> = z.number()
  .int()
  .min(0)
  .max(MAX_INT32);

const BoundedTextSchema: z.ZodType<string, string> = z.string().min(1).max(255);

const PositiveQueryIntSchema: z.ZodType<number, number | string> = z.union([
  PositiveIntValueSchema,
  z.codec(z.string().regex(/^[1-9]\d*$/), PositiveIntValueSchema, {
    decode: (value: string) => Number.parseInt(value, 10),
    encode: (value: number) => String(value),
  }),
]);

export const AuthorSchema: z.ZodType<ChirperAuthorDto, ChirperAuthorDto> = z.object({
  id: PositiveIntValueSchema.describe('Author identifier'),
  username: BoundedTextSchema.describe('Author username'),
  created_at: z.string().datetime().describe('UTC ISO-8601 creation timestamp'),
  updated_at: z.string().datetime().describe('UTC ISO-8601 update timestamp'),
});

export const ChirpSchema: z.ZodType<ChirperChirpDto, ChirperChirpDto> = z.object({
  id: PositiveIntValueSchema.describe('Chirp identifier'),
  text: BoundedTextSchema.describe('Chirp body text'),
  author_id: PositiveIntValueSchema.describe('Foreign key to authors.id'),
  created_at: z.string().datetime().describe('UTC ISO-8601 creation timestamp'),
  updated_at: z.string().datetime().describe('UTC ISO-8601 update timestamp'),
  author: AuthorSchema.describe('Nested author record'),
});

export const ChirpPageSchema: z.ZodType<ChirperPageDto, ChirperPageDto> = z.object({
  count: NonNegativeIntValueSchema.describe('Total number of chirps'),
  next: z.string().nullable().describe('Relative URL for the next page, if any'),
  previous: z.string().nullable().describe('Relative URL for the previous page, if any'),
  results: z.array(ChirpSchema).describe('Paginated chirps ordered newest-first'),
});

export const ChirpListInputSchema: z.ZodType<
  ChirpListInput,
  { readonly page?: number | string } | undefined
> = z.object({
  page: PositiveQueryIntSchema.optional().describe('1-based page number (defaults to 1)'),
}).optional();

export const ChirpIdInputSchema: z.ZodType<ChirpIdInput, { readonly id: number | string }> = z
  .object({
    id: PositiveQueryIntSchema.describe('Chirp identifier'),
  });

export const ChirpsContractV1: {
  readonly list: BaseContractRoute<typeof ChirpListInputSchema, typeof ChirpPageSchema>;
  readonly detail: BaseContractRoute<typeof ChirpIdInputSchema, typeof ChirpSchema>;
} = {
  list: baseContract
    .route({ method: 'GET', path: '/chirps' })
    .meta({ access: { authentication: 'none' } })
    .input(ChirpListInputSchema)
    .output(ChirpPageSchema),
  detail: baseContract
    .route({ method: 'GET', path: '/chirps/{id}' })
    .meta({ access: { authentication: 'none' } })
    .input(ChirpIdInputSchema)
    .output(ChirpSchema),
};

export const ChirpsV1: Implementer<
  typeof ChirpsContractV1,
  Record<never, never>,
  Record<never, never>
> = implement(ChirpsContractV1);

export type ChirperRouter = {
  readonly v1: {
    readonly chirps: {
      readonly list: ReturnType<typeof ChirpsV1.list.handler>;
      readonly detail: ReturnType<typeof ChirpsV1.detail.handler>;
    };
  };
};

export function createChirperRouter(repository: ChirperRepository): ChirperRouter {
  return {
    v1: {
      chirps: {
        list: ChirpsV1.list.handler(async ({ input, errors }) => {
          const pageNumber = input?.page ?? 1;
          const page = await repository.findPage(pageNumber, 50);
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
        detail: ChirpsV1.detail.handler(async ({ input, errors }) => {
          const chirp = await repository.findById(input.id);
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
      },
    },
  };
}
