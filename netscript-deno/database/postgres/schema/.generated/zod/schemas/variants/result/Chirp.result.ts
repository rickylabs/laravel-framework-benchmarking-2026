import * as z from 'zod/v4';
// prettier-ignore
export const ChirpResultSchema = z.object({
    id: z.number().int(),
    text: z.string(),
    author_id: z.number().int(),
    created_at: z.date(),
    updated_at: z.date(),
    author: z.unknown()
}).strict();

export type ChirpResultType = z.infer<typeof ChirpResultSchema>;
