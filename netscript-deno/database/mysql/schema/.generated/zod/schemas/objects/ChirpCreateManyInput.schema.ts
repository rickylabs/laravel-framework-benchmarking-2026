import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';


const makeSchema = () => z.object({
  id: z.number().int().optional(),
  text: z.string().max(255),
  author_id: z.number().int(),
  created_at: z.coerce.date().optional(),
  updated_at: z.coerce.date().optional()
}).strict();
export const ChirpCreateManyInputObjectSchema: z.ZodType<Prisma.ChirpCreateManyInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpCreateManyInput>;
export const ChirpCreateManyInputObjectZodSchema = makeSchema();
