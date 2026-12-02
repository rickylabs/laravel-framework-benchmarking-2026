import { baseContract } from '@netscript/contracts';
import { z } from 'zod';

export const EchoAuthorSchema = z.object({
  id: z.number().int().min(1),
  username: z.string().min(1),
  verified: z.boolean(),
});

export const EchoItemSchema = z.object({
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
});

export const EchoValidateInputSchema = z.object({
  requestId: z.string().min(1),
  author: EchoAuthorSchema,
  items: z.array(EchoItemSchema).min(1).max(5000),
});

export const EchoValidateOutputSchema = z.object({
  ok: z.literal(true),
  count: z.number().int().min(1),
  checksum: z.number().int().nonnegative(),
  data: EchoValidateInputSchema,
});

export const EchoContractV1 = {
  validate: baseContract
    .route({ method: 'POST', path: '/echo/validate' })
    .input(EchoValidateInputSchema)
    .output(EchoValidateOutputSchema),
};

export type EchoValidateInput = z.infer<typeof EchoValidateInputSchema>;
export type EchoValidateOutput = z.infer<typeof EchoValidateOutputSchema>;
