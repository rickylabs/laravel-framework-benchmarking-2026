/**
 * Enterprise Chirper v2 contract surface.
 *
 * Single Zod 4 + oRPC + Stream contract projecting:
 *   - OpenAPI 3.1 JSON (`/api/openapi.json`)
 *   - Scalar Docs UI (`/api/docs`)
 *   - oRPC RPC endpoints (`/api/rpc/v1/chirps/*`)
 *   - REST endpoints (`/api/v1/chirps`, `/api/v1/chirps/{id}`, `/api/v1/mentions`)
 *   - Authorizing SSE stream (`/api/streams/chirps/{channel}`)
 *   - Typed HTTP SDK client + RFC 0011 in-process SDK client + declarative contributions
 *
 * @module
 */

import {
  type AuthorDto,
  type ChirpDto,
  ChirpIdInputSchema,
  type ChirpIdInput,
  ChirpListInputSchema,
  type ChirpListInput,
  type ChirpPageDto,
  ChirpPageSchema,
  ChirpSchema,
} from '@netscript-deno/contracts';
import { baseContract, type BaseContractRoute } from '@netscript/contracts';
import { defineStreamEndpoint } from '@netscript/contracts/streams';
import { defineSdkClientContribution } from '@netscript/sdk/client';
import { z } from 'zod';

const MAX_INT32 = 2_147_483_647;

/** Input payload for POST /api/v1/chirps (wire boundary). */
export interface CreateChirpInput {
  readonly text: string;
  readonly author_id: number;
  readonly simulatePoison?: boolean;
}

/** Strict domain validation schema enforced inside the handler with typed 422 errors. */
export const CreateChirpDomainSchema: z.ZodType<
  { readonly text: string; readonly author_id: number; readonly simulatePoison?: boolean },
  CreateChirpInput
> = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Chirp text must contain at least 1 non-whitespace character')
    .max(280, 'Chirp text must be at most 280 characters')
    .refine(
      (value) => !value.includes('\u0000') && !value.toLowerCase().includes('<script'),
      'Chirp text contains disallowed characters',
    ),
  author_id: z.number().int().min(1).max(MAX_INT32),
  simulatePoison: z.boolean().optional(),
});

/** Output payload for POST /api/v1/chirps. */
export interface CreateChirpResult {
  readonly chirp: ChirpDto;
  readonly created: boolean;
  readonly idempotentReplay: boolean;
  readonly mentions: readonly string[];
  readonly auditJobId: string;
  readonly traceparent: string;
}

/** Query input for GET /api/v1/mentions. */
export type MentionsListInput = Readonly<{ limit?: number }> | undefined;

/** Asynchronous mention & audit record written by @netscript/queue worker. */
export interface MentionAuditRecord {
  readonly chirpId: number;
  readonly authorId: number;
  readonly mentions: readonly string[];
  readonly principal: string;
  readonly traceparent: string;
  readonly attemptCount: number;
  readonly processedAt: string;
}

/** Response envelope for GET /api/v1/mentions. */
export interface MentionsListResult {
  readonly count: number;
  readonly processedTotal: number;
  readonly retriedTotal: number;
  readonly deadLetterDepth: number;
  readonly items: readonly MentionAuditRecord[];
}

export type { AuthorDto, ChirpDto, ChirpIdInput, ChirpListInput, ChirpPageDto };

const PositiveIntSchema: z.ZodType<number, number> = z.number().int().min(1).max(MAX_INT32);

const PositiveQueryIntSchema: z.ZodType<number, number | string> = z.union([
  PositiveIntSchema,
  z.codec(z.string().regex(/^[1-9]\d*$/), PositiveIntSchema, {
    decode: (value: string) => Number.parseInt(value, 10),
    encode: (value: number) => String(value),
  }),
]);

/** Wire schema for POST /api/v1/chirps (domain rules produce typed 422 VALIDATION_ERROR). */
export const CreateChirpInputSchema: z.ZodType<CreateChirpInput, CreateChirpInput> = z.object({
  text: z.string().describe('Chirp body text (1..280 trimmed characters)'),
  author_id: z.number().int().describe('Author ID in authors table'),
  simulatePoison: z.boolean().optional().describe('Optional test flag triggering audit retry/DLQ'),
});

/** Output schema for POST /api/v1/chirps. */
export const CreateChirpResultSchema: z.ZodType<CreateChirpResult, CreateChirpResult> = z.object({
  chirp: ChirpSchema,
  created: z.boolean(),
  idempotentReplay: z.boolean(),
  mentions: z.array(z.string()),
  auditJobId: z.string(),
  traceparent: z.string(),
});

/** Query schema for GET /api/v1/mentions. */
export const MentionsListInputSchema: z.ZodType<
  MentionsListInput,
  { readonly limit?: number | string } | undefined
> = z.object({
  limit: PositiveQueryIntSchema.optional().describe('Max audit records to return (default 50)'),
}).optional();

/** Schema for one queued mention audit entry. */
export const MentionAuditRecordSchema: z.ZodType<MentionAuditRecord, MentionAuditRecord> = z
  .object({
    chirpId: PositiveIntSchema,
    authorId: PositiveIntSchema,
    mentions: z.array(z.string()),
    principal: z.string(),
    traceparent: z.string(),
    attemptCount: z.number().int().min(1),
    processedAt: z.string().datetime(),
  });

/** Output schema for GET /api/v1/mentions. */
export const MentionsListResultSchema: z.ZodType<MentionsListResult, MentionsListResult> = z
  .object({
    count: z.number().int().min(0),
    processedTotal: z.number().int().min(0),
    retriedTotal: z.number().int().min(0),
    deadLetterDepth: z.number().int().min(0),
    items: z.array(MentionAuditRecordSchema),
  });

/** Enterprise Chirps v2 oRPC contract with per-procedure RFC 0012 access metadata. */
export const EnterpriseChirpsContractV2: {
  readonly list: BaseContractRoute<typeof ChirpListInputSchema, typeof ChirpPageSchema>;
  readonly detail: BaseContractRoute<typeof ChirpIdInputSchema, typeof ChirpSchema>;
  readonly create: BaseContractRoute<typeof CreateChirpInputSchema, typeof CreateChirpResultSchema>;
  readonly mentions: BaseContractRoute<
    typeof MentionsListInputSchema,
    typeof MentionsListResultSchema
  >;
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
  create: baseContract
    .route({ method: 'POST', path: '/chirps', successStatus: 201 })
    .meta({
      access: {
        authentication: 'required',
        authorization: { scopes: ['chirps:write'] },
      },
    })
    .input(CreateChirpInputSchema)
    .output(CreateChirpResultSchema),
  mentions: baseContract
    .route({ method: 'GET', path: '/mentions' })
    .meta({
      access: {
        authentication: 'required',
        authorization: { scopes: ['chirps:read'] },
      },
    })
    .input(MentionsListInputSchema)
    .output(MentionsListResultSchema),
};

/** Full contract tree matching the service router hierarchy (`v1.chirps.*`) for contract authz. */
export const EnterpriseChirpsServiceContract: {
  readonly v1: {
    readonly chirps: typeof EnterpriseChirpsContractV2;
  };
} = {
  v1: {
    chirps: EnterpriseChirpsContractV2,
  },
};

/** Authorizing RFC 0009 live SSE feed stream endpoint. */
export const EnterpriseLiveStreamEndpoint = defineStreamEndpoint({
  id: 'chirps.live',
  path: '/api/streams/chirps/{channel}',
  params: z.object({ channel: z.string().min(1) }),
  clientAuth: 'bearer',
  access: {
    authentication: 'required',
    authorization: { scopes: ['chirps:read'] },
  },
});

/** Declarative SDK client contribution attaching per-call Bearer credentials. */
export const enterpriseBearerContribution = defineSdkClientContribution<{
  bearerToken?: string;
}>()({
  protocol: { family: 'netscript.sdk-client', major: 1 },
  id: 'chirper:bearer-auth',
  context: { bearerToken: 'optional' },
  headerKeys: ['authorization'],
  responseCache: {
    mode: 'partitioned',
    partition: ({ context }) => context.bearerToken ? `auth:${context.bearerToken.length}` : 'anon',
  },
  prepare: ({ context }) =>
    context.bearerToken ? { headers: { authorization: `Bearer ${context.bearerToken}` } } : {},
});

/** Declarative SDK client contribution attaching an idempotency key for safe retries. */
export const enterpriseIdempotencyContribution = defineSdkClientContribution<{
  idempotencyKey?: string;
}>()({
  protocol: { family: 'netscript.sdk-client', major: 1 },
  id: 'chirper:idempotency',
  context: { idempotencyKey: 'optional' },
  headerKeys: ['idempotency-key'],
  responseCache: { mode: 'direct-only' },
  prepare: ({ context }) =>
    context.idempotencyKey ? { headers: { 'idempotency-key': context.idempotencyKey } } : {},
});
