import * as z from 'zod/v4';

export const ChirpOrderByRelevanceFieldEnumSchema = z.enum(['text'])

export type ChirpOrderByRelevanceFieldEnum = z.infer<typeof ChirpOrderByRelevanceFieldEnumSchema>;