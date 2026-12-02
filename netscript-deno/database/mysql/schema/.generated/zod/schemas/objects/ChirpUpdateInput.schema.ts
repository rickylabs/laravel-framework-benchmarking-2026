import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { StringFieldUpdateOperationsInputObjectSchema as StringFieldUpdateOperationsInputObjectSchema } from './StringFieldUpdateOperationsInput.schema.ts';
import { DateTimeFieldUpdateOperationsInputObjectSchema as DateTimeFieldUpdateOperationsInputObjectSchema } from './DateTimeFieldUpdateOperationsInput.schema.ts'

const makeSchema = () => z.object({
  text: z.union([z.string().max(255), StringFieldUpdateOperationsInputObjectSchema]).optional(),
  created_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional(),
  updated_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional(),
  author_id: z.number().int()
}).strict();
export const ChirpUpdateInputObjectSchema: z.ZodType<Prisma.ChirpUpdateInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpUpdateInput>;
export const ChirpUpdateInputObjectZodSchema = makeSchema();
