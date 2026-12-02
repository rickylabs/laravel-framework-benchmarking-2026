import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { IntFieldUpdateOperationsInputObjectSchema as IntFieldUpdateOperationsInputObjectSchema } from './IntFieldUpdateOperationsInput.schema.ts';
import { StringFieldUpdateOperationsInputObjectSchema as StringFieldUpdateOperationsInputObjectSchema } from './StringFieldUpdateOperationsInput.schema.ts';
import { DateTimeFieldUpdateOperationsInputObjectSchema as DateTimeFieldUpdateOperationsInputObjectSchema } from './DateTimeFieldUpdateOperationsInput.schema.ts'

const makeSchema = () => z.object({
  id: z.union([z.number().int(), IntFieldUpdateOperationsInputObjectSchema]).optional(),
  text: z.union([z.string().max(255), StringFieldUpdateOperationsInputObjectSchema]).optional(),
  author_id: z.union([z.number().int(), IntFieldUpdateOperationsInputObjectSchema]).optional(),
  created_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional(),
  updated_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional()
}).strict();
export const ChirpUncheckedUpdateManyInputObjectSchema: z.ZodType<Prisma.ChirpUncheckedUpdateManyInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpUncheckedUpdateManyInput>;
export const ChirpUncheckedUpdateManyInputObjectZodSchema = makeSchema();
