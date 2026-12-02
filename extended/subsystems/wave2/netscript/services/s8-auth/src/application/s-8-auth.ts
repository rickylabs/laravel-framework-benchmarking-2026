/** s8-auth use-cases and the collapsed repository port. */
import type {
  S8AuthListItemV1 as Entity,
  S8AuthUpdateStatusInputV1 as UpdateStatusInput,
} from '@wave2-chirper/contracts';
import { type ListInput, listQuery, listResult, statusSummary } from '../domain/s-8-auth.ts';

import type { RecordActivityPublisher, RecordActor } from '../domain/record-activity.ts';

export interface S8AuthRepository {
  list(query: ReturnType<typeof listQuery>): Promise<{ items: Entity[]; total: number }>;
  updateStatus(id: number, status: Entity['status'], summary: string): Promise<Entity | null>;
}

export function createS8AuthApplication(
  repository: S8AuthRepository,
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

export type S8AuthApplication = ReturnType<typeof createS8AuthApplication>;
