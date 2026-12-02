/**
 * Single Zod 4 + oRPC contract source for Enterprise Chirper (`chirps-service` + `feed-bff`)
 * and OpenAPI 3.1 specification projection.
 *
 * @module
 */

import { baseContract } from '@netscript/contracts';
import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import { z } from 'zod';

const MAX_INT32 = 2_147_483_647;

export interface AuthorDto {
  readonly id: number;
  readonly username: string;
}

export interface ChirpDto {
  readonly id: number;
  readonly text: string;
  readonly author_id: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly tags?: string | null;
  readonly author: AuthorDto;
}

export interface ChirpsPageDto {
  readonly items: readonly ChirpDto[];
  readonly count: number;
  readonly page: number;
  readonly next: string | null;
  readonly previous: string | null;
}

export interface FeedPageDto extends ChirpsPageDto {
  readonly source: 'bff';
}

export interface CreateChirpInput {
  readonly text: string;
  readonly authorId?: number;
  readonly poisonJob?: boolean;
  readonly tags?: string | null;
}

export interface UpdateChirpInput {
  readonly id: number | string;
  readonly text: string;
}

export interface PublishWorkflowInput {
  readonly text: string;
  readonly authorId?: number;
  readonly failAtStep?: 'index' | 'notify';
}

export interface WorkflowRunDto {
  readonly id: string;
  readonly state: 'completed' | 'compensated';
  readonly chirp_id: number | null;
  readonly steps: readonly string[];
}

export interface AuditRecordDto {
  readonly chirp_id: number;
  readonly status: string;
  readonly trace_id: string;
  readonly attempts: number;
}

export interface DlqItemDto {
  readonly id: string;
  readonly chirp_id: number;
  readonly attempts: number;
  readonly last_error: string;
  readonly payload: unknown;
}

export interface DlqListDto {
  readonly items: readonly DlqItemDto[];
}

export interface RevokeTokenInput {
  readonly token: string;
}

export interface RevokeTokenDto {
  readonly revoked: boolean;
}

export const AuthorDtoSchema: z.ZodType<AuthorDto, AuthorDto> = z.object({
  id: z.number().int().min(1),
  username: z.string(),
});

export const ChirpDtoSchema: z.ZodType<ChirpDto, ChirpDto> = z.object({
  id: z.number().int().min(1),
  text: z.string(),
  author_id: z.number().int().min(1),
  created_at: z.string(),
  updated_at: z.string(),
  tags: z.string().nullable().optional(),
  author: AuthorDtoSchema,
});

export const ChirpsPageSchema: z.ZodType<ChirpsPageDto, ChirpsPageDto> = z.object({
  items: z.array(ChirpDtoSchema),
  count: z.number().int().min(0),
  page: z.number().int().min(1),
  next: z.string().nullable(),
  previous: z.string().nullable(),
});

export const FeedPageSchema: z.ZodType<FeedPageDto, FeedPageDto> = z.object({
  items: z.array(ChirpDtoSchema),
  count: z.number().int().min(0),
  page: z.number().int().min(1),
  next: z.string().nullable(),
  previous: z.string().nullable(),
  source: z.literal('bff'),
});

export const ErrorResponseSchema: z.ZodType<
  { readonly code: string; readonly message: string },
  { readonly code: string; readonly message: string }
> = z.object({
  code: z.string(),
  message: z.string(),
});

export const PageQueryInputSchema: z.ZodType<
  Readonly<{ page?: number | string }> | undefined,
  Readonly<{ page?: number | string }> | undefined
> = z.object({
  page: z.union([z.number().int(), z.string()]).optional(),
}).optional();

export const IdParamInputSchema: z.ZodType<
  Readonly<{ id: number | string }>,
  Readonly<{ id: number | string }>
> = z.object({
  id: z.union([z.number().int(), z.string()]),
});

export const CreateChirpInputSchema: z.ZodType<CreateChirpInput, CreateChirpInput> = z.object({
  text: z.string().trim().min(1, 'Chirp text must be 1..280 characters').max(280),
  authorId: z.number().int().min(1).max(MAX_INT32).optional(),
  poisonJob: z.boolean().optional(),
  tags: z.string().max(255).nullable().optional(),
});

export const UpdateChirpInputSchema: z.ZodType<UpdateChirpInput, UpdateChirpInput> = z.object({
  id: z.union([z.number().int(), z.string()]),
  text: z.string().trim().min(1, 'Chirp text must be 1..280 characters').max(280),
});

export const PublishWorkflowInputSchema: z.ZodType<PublishWorkflowInput, PublishWorkflowInput> =
  z.object({
    text: z.string().trim().min(1, 'Chirp text must be 1..280 characters').max(280),
    authorId: z.number().int().min(1).max(MAX_INT32).optional(),
    failAtStep: z.enum(['index', 'notify']).optional(),
  });

export const WorkflowRunSchema: z.ZodType<WorkflowRunDto, WorkflowRunDto> = z.object({
  id: z.string(),
  state: z.enum(['completed', 'compensated']),
  chirp_id: z.number().int().nullable(),
  steps: z.array(z.string()),
});

export const WorkflowRunIdInputSchema: z.ZodType<
  Readonly<{ runId: string }>,
  Readonly<{ runId: string }>
> = z.object({
  runId: z.string().min(1),
});

export const AuditChirpIdInputSchema: z.ZodType<
  Readonly<{ chirpId: number | string }>,
  Readonly<{ chirpId: number | string }>
> = z.object({
  chirpId: z.union([z.number().int(), z.string()]),
});

export const AuditRecordSchema: z.ZodType<AuditRecordDto, AuditRecordDto> = z.object({
  chirp_id: z.number().int(),
  status: z.string(),
  trace_id: z.string(),
  attempts: z.number().int(),
});

export const DlqListSchema: z.ZodType<DlqListDto, DlqListDto> = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      chirp_id: z.number().int(),
      attempts: z.number().int(),
      last_error: z.string(),
      payload: z.unknown(),
    }),
  ),
});

export const RevokeTokenInputSchema: z.ZodType<RevokeTokenInput, RevokeTokenInput> = z.object({
  token: z.string().min(1),
});

export const RevokeTokenOutputSchema: z.ZodType<RevokeTokenDto, RevokeTokenDto> = z.object({
  revoked: z.boolean(),
});

export const ChirpsContract = {
  v1: {
    chirps: {
      list: baseContract
        .route({
          method: 'GET',
          path: '/chirps',
          summary: 'List published chirps (paginated 50/page)',
        })
        .meta({ access: { authentication: 'none' } })
        .input(PageQueryInputSchema)
        .output(ChirpsPageSchema),
      detail: baseContract
        .route({
          method: 'GET',
          path: '/chirps/{id}',
          summary: 'Fetch published chirp by ID',
        })
        .meta({ access: { authentication: 'none' } })
        .input(IdParamInputSchema)
        .output(ChirpDtoSchema),
      create: baseContract
        .route({
          method: 'POST',
          path: '/chirps',
          summary: 'Create chirp idempotently with outbox & stream emission',
          successStatus: 201,
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { scopes: ['chirps:write'] },
          },
        })
        .input(CreateChirpInputSchema)
        .output(ChirpDtoSchema),
      update: baseContract
        .route({
          method: 'PATCH',
          path: '/chirps/{id}',
          summary: 'Update chirp text and invalidate distributed cache',
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { scopes: ['chirps:write'] },
          },
        })
        .input(UpdateChirpInputSchema)
        .output(ChirpDtoSchema),
    },
    workflows: {
      publish: baseContract
        .route({
          method: 'POST',
          path: '/workflows/publish',
          summary: 'Execute 3-step compensating publish workflow (Saga)',
          successStatus: 201,
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { scopes: ['chirps:write'] },
          },
        })
        .input(PublishWorkflowInputSchema)
        .output(WorkflowRunSchema),
      status: baseContract
        .route({
          method: 'GET',
          path: '/workflows/{runId}',
          summary: 'Inspect publish workflow run status',
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { scopes: ['chirps:read'] },
          },
        })
        .input(WorkflowRunIdInputSchema)
        .output(WorkflowRunSchema),
    },
    admin: {
      audit: baseContract
        .route({
          method: 'GET',
          path: '/admin/audit/{chirpId}',
          summary: 'Inspect outbox audit record for a chirp',
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { roles: ['admin'] },
          },
        })
        .input(AuditChirpIdInputSchema)
        .output(AuditRecordSchema),
      dlq: baseContract
        .route({
          method: 'GET',
          path: '/admin/dlq',
          summary: 'List dead-letter outbox jobs',
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { roles: ['admin'] },
          },
        })
        .output(DlqListSchema),
      revokeToken: baseContract
        .route({
          method: 'POST',
          path: '/admin/tokens/revoke',
          summary: 'Revoke bearer token globally across replicas and active SSE streams',
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { roles: ['admin'] },
          },
        })
        .input(RevokeTokenInputSchema)
        .output(RevokeTokenOutputSchema),
    },
  },
};

export const FeedContract = {
  v1: {
    feed: {
      list: baseContract
        .route({
          method: 'GET',
          path: '/feed',
          summary: 'Fetch BFF-aggregated feed via chirps-service',
        })
        .meta({ access: { authentication: 'none' } })
        .input(PageQueryInputSchema)
        .output(FeedPageSchema),
      create: baseContract
        .route({
          method: 'POST',
          path: '/feed/chirps',
          summary: 'Publish chirp via feed-bff S2S proxy',
          successStatus: 201,
        })
        .meta({
          access: {
            authentication: 'required',
            authorization: { scopes: ['chirps:write'] },
          },
        })
        .input(CreateChirpInputSchema)
        .output(ChirpDtoSchema),
    },
  },
};

export const EnterpriseCombinedContract = {
  v1: {
    ...ChirpsContract.v1,
    ...FeedContract.v1,
  },
} as const;

export async function generateEnterpriseOpenApiSpec(): Promise<Record<string, unknown>> {
  const generator = new OpenAPIGenerator({
    schemaConverters: [new ZodToJsonSchemaConverter()],
  });
  const rawSpec = await generator.generate(EnterpriseCombinedContract, {
    info: {
      title: 'NetScript Enterprise Chirper API',
      version: '2.0.0',
      description:
        'Contract-first PostgreSQL 18 Enterprise Chirper service built with NetScript v0.0.10.',
    },
    servers: [{ url: '/' }],
  }) as Record<string, unknown>;

  const rawPaths = (rawSpec.paths ?? {}) as Record<string, unknown>;
  const prefixedPaths: Record<string, unknown> = {};
  for (const [pathKey, item] of Object.entries(rawPaths)) {
    const fullPath = pathKey.startsWith('/api/v1') ? pathKey : `/api/v1${pathKey}`;
    prefixedPaths[fullPath] = item;
  }
  prefixedPaths['/api/v1/stream/chirps'] = {
    get: {
      summary: 'Authorized SSE feed with Last-Event-ID resume and global token revocation',
      security: [{ bearerAuth: [] }],
      parameters: [
        {
          name: 'after',
          in: 'query',
          required: false,
          schema: { type: 'integer' },
        },
      ],
      responses: {
        '200': {
          description: 'text/event-stream chirp.created event stream',
        },
        '401': {
          description: 'Unauthorized or revoked bearer token',
        },
      },
    },
  };

  const components = (rawSpec.components ?? {}) as Record<string, unknown>;
  const existingSchemas = (components.schemas ?? {}) as Record<string, unknown>;

  return {
    ...rawSpec,
    openapi: typeof rawSpec.openapi === 'string' ? rawSpec.openapi : '3.1.1',
    servers: [{ url: '/' }],
    paths: prefixedPaths,
    components: {
      ...components,
      securitySchemes: {
        ...(components.securitySchemes as Record<string, unknown> | undefined),
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
        },
      },
      schemas: {
        ...existingSchemas,
        AuthorDTO: {
          type: 'object',
          required: ['id', 'username'],
          properties: {
            id: { type: 'integer' },
            username: { type: 'string' },
          },
        },
        ChirpDTO: {
          type: 'object',
          required: ['id', 'text', 'author_id', 'created_at', 'updated_at', 'author'],
          properties: {
            id: { type: 'integer' },
            text: { type: 'string' },
            author_id: { type: 'integer' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
            tags: { type: ['string', 'null'] },
            author: { $ref: '#/components/schemas/AuthorDTO' },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
  };
}
