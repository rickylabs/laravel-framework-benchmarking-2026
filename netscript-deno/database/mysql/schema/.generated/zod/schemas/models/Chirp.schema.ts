import * as z from 'zod/v4';

export const ChirpSchema = z.object({
  id: z.number().int(),
  text: z.string(),
  author_id: z.number().int(),
  created_at: z.date(),
  updated_at: z.date(),
});

export type ChirpType = z.infer<typeof ChirpSchema>;
