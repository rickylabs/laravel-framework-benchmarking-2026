/** s2-bff use-cases and the collapsed repository port. */
import type {
  S2BffListItemV1 as Entity,
  S2BffUpdateStatusInputV1 as UpdateStatusInput,
} from '@wave2-chirper/contracts';
import { type ListInput, listQuery, listResult, statusSummary } from '../domain/s-2-bff.ts';

import type { RecordActivityPublisher, RecordActor } from '../domain/record-activity.ts';

export interface S2BffRepository {
  list(query: ReturnType<typeof listQuery>): Promise<{ items: Entity[]; total: number }>;
  updateStatus(id: number, status: Entity['status'], summary: string): Promise<Entity | null>;
}

export function createS2BffApplication(
  repository: S2BffRepository,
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

export type S2BffApplication = ReturnType<typeof createS2BffApplication>;
