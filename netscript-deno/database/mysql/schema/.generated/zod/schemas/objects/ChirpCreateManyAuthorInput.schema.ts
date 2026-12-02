import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';


const makeSchema = () => z.object({
  id: z.number().int().optional(),
  text: z.string().max(255),
  created_at: z.coerce.date().optional(),
  updated_at: z.coerce.date().optional()
}).strict();
export const ChirpCreateManyAuthorInputObjectSchema: z.ZodType<Prisma.ChirpCreateManyAuthorInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpCreateManyAuthorInput>;
export const ChirpCreateManyAuthorInputObjectZodSchema = makeSchema();
