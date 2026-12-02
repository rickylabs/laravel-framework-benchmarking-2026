/** s10-validation use-cases and the collapsed repository port. */
import type {
  S10ValidationListItemV1 as Entity,
  S10ValidationUpdateStatusInputV1 as UpdateStatusInput,
} from '@wave3-chirper/contracts';
import { type ListInput, listQuery, listResult, statusSummary } from '../domain/s-10-validation.ts';

import type { RecordActivityPublisher, RecordActor } from '../domain/record-activity.ts';

export interface S10ValidationRepository {
  list(query: ReturnType<typeof listQuery>): Promise<{ items: Entity[]; total: number }>;
  updateStatus(id: number, status: Entity['status'], summary: string): Promise<Entity | null>;
}

export function createS10ValidationApplication(
  repository: S10ValidationRepository,
  activity?: RecordActivityPublisher,
) {
  const publish = async (...args: Parameters<RecordActivityPublisher['record']>) => {
    try {
      await activity?.record(...args);
    } catch (error) {
      console.warn('Record activity delivery failed after a committed mutation.', error);
    }
  };
  return {
    async list(input: ListInput) {
      const { items, total } = await repository.list(listQuery(input));
      return listResult(input, items, total);
    },
    async updateStatus(input: UpdateStatusInput, actor?: RecordActor) {
      const record = await repository.updateStatus(
        input.id,
        input.status,
        statusSummary(input.status),
      );
      if (record) await publish('updated', record, actor);
      return record;
    },
  };
}

export type S10ValidationApplication = ReturnType<typeof createS10ValidationApplication>;
