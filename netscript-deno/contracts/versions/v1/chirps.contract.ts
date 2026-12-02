/**
 * Chirps contract — Version 1.
 *
 * Shared Zod 4 + oRPC contract surface between the Chirper service, OpenAPI 3.1,
 * Scalar Docs, and typed SDK callers.
 *
 * @module
 */

import { baseContract, type BaseContractRoute } from '@netscript/contracts';
import { implement, type Implementer } from '@orpc/server';
import { z } from 'zod';

const MAX_INT32 = 2_147_483_647;

/** Author DTO shape matching the serialized Chirper author payload. */
export interface AuthorDto {
  readonly id: number;
  readonly username: string;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Chirp DTO shape matching the serialized Chirper payload. */
export interface ChirpDto {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly author: AuthorDto;
}

/** Paginated Chirper feed response envelope. */
export interface ChirpPageDto {
  readonly count: number;
  readonly next: string | null;
  readonly previous: string | null;
  readonly results: readonly ChirpDto[];
}

/** Input shape for listing chirps. */
export type ChirpListInput = Readonly<{ page?: number }> | undefined;

/** Input shape for fetching a single chirp. */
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

/** Author schema matching the serialized Chirper author shape. */
export const AuthorSchema: z.ZodType<AuthorDto, AuthorDto> = z.object({
  id: PositiveIntValueSchema.describe('Author identifier'),
  username: BoundedTextSchema.describe('Author username'),
  created_at: z.string().datetime().describe('UTC ISO-8601 creation timestamp'),
  updated_at: z.string().datetime().describe('UTC ISO-8601 update timestamp'),
});

/** Chirp schema matching the serialized Chirper item shape. */
export const ChirpSchema: z.ZodType<ChirpDto, ChirpDto> = z.object({
  id: PositiveIntValueSchema.describe('Chirp identifier'),
  text: BoundedTextSchema.describe('Chirp body text'),
  author_id: PositiveIntValueSchema.describe('Foreign key to authors.id'),
  created_at: z.string().datetime().describe('UTC ISO-8601 creation timestamp'),
  updated_at: z.string().datetime().describe('UTC ISO-8601 update timestamp'),
  author: AuthorSchema.describe('Nested author record'),
});

/** Paginated Chirper feed response envelope (50 items/page). */
export const ChirpPageSchema: z.ZodType<ChirpPageDto, ChirpPageDto> = z.object({
  count: NonNegativeIntValueSchema.describe('Total number of chirps'),
  next: z.string().nullable().describe('Relative URL for the next page, if any'),
  previous: z.string().nullable().describe('Relative URL for the previous page, if any'),
  results: z.array(ChirpSchema).describe('Paginated chirps ordered newest-first'),
});

/** Query input schema for GET /api/v1/chirps. */
export const ChirpListInputSchema: z.ZodType<
  ChirpListInput,
  { readonly page?: number | string } | undefined
> = z.object({
  page: PositiveQueryIntSchema.optional().describe('1-based page number (defaults to 1)'),
}).optional();

/** Path input schema for GET /api/v1/chirps/{id}. */
export const ChirpIdInputSchema: z.ZodType<ChirpIdInput, { readonly id: number | string }> = z
  .object({
    id: PositiveQueryIntSchema.describe('Chirp identifier'),
  });

/** Version 1 Chirper contract router. */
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

/** Implemented contract ready for `.handler()` binding in the service router. */
export const ChirpsV1: Implementer<
  typeof ChirpsContractV1,
  Record<never, never>,
  Record<never, never>
> = implement(ChirpsContractV1);
