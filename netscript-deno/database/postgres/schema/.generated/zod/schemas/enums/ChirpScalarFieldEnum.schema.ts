import * as z from 'zod/v4';

export const ChirpScalarFieldEnumSchema = z.enum(['id', 'text', 'author_id', 'created_at', 'updated_at'])

export type ChirpScalarFieldEnum = z.infer<typeof ChirpScalarFieldEnumSchema>;