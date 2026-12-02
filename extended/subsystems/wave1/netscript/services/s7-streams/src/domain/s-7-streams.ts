import type { S7StreamsListInputV1 } from '@wave1-chirper/contracts';

/** Pure s7-streams list and lifecycle policy. */
export type ListInput = S7StreamsListInputV1;

export function listQuery(input: ListInput) {
  return {
    ...input,
    search: input.search?.trim().toLowerCase(),
    sortBy: input.sortBy ?? 'createdAt',
    sortOrder: input.sortOrder ?? 'desc',
  };
}

export function listResult<T>(input: ListInput, items: T[], total: number) {
  return {
    items,
    total,
    limit: input.limit,
    offset: input.offset,
    hasMore: input.offset + input.limit < total,
  };
}

export function statusSummary(status: NonNullable<ListInput['status']>): string {
  return `Status changed to ${status.replaceAll('_', ' ')} through the typed service.`;
}
