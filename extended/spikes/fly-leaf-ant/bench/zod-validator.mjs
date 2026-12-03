import { z } from 'zod';

const EchoSchemaZod = z.object({
  requestId: z.string().min(1),
  author: z.object({
    id: z.number().int().min(1),
    username: z.string().min(1),
    verified: z.boolean(),
  }),
  items: z
    .array(
      z.object({
        id: z.number().int().min(1),
        text: z.string().min(1).max(1000),
        tags: z.array(z.string()),
        metrics: z.object({
          likes: z.number().int().min(0),
          reposts: z.number().int().min(0),
        }),
        nested: z.object({
          region: z.enum(['us', 'eu', 'apac']),
          flags: z.array(z.boolean()),
        }),
      }),
    )
    .min(1)
    .max(5000),
});

export function validateEchoZod(raw) {
  const parsed = EchoSchemaZod.safeParse(raw);
  if (!parsed.success) return null;
  const items = parsed.data.items;
  let checksum = 0;
  for (let i = 0; i < items.length; i++) {
    checksum += items[i].id + items[i].metrics.likes;
  }
  return { count: items.length, checksum, data: parsed.data };
}
