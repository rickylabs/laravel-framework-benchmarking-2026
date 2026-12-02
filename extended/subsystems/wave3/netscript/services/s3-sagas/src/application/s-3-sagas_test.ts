import { createS3SagasApplication } from './s-3-sagas.ts';
import { createMemoryS3SagasRepository } from '../adapters/memory-s-3-sagas-repository.ts';

Deno.test('s3-sagas use-cases page, search and update instance-owned records', async () => {
  const application = createS3SagasApplication(createMemoryS3SagasRepository());
  const query = { offset: 0, limit: 1, search: ' INTEGRATION ' };
  const first = await application.list(query);
  if (first.items.length !== 1 || first.total !== 5 || !first.hasMore) {
    throw new Error('Unexpected searched page');
  }
  const updated = await application.updateStatus({ id: first.items[0].id, status: 'cancelled' });
  if (!updated || updated.status !== 'cancelled' || first.items[0].status !== 'awaiting_payment') {
    throw new Error('Repository must return snapshots');
  }
  const fresh = createS3SagasApplication(createMemoryS3SagasRepository());
  // Check the mutated record in a new instance, not an unrelated newest seed row.
  const page = await fresh.list(query);
  if (
    page.items[0]?.id !== first.items[0].id || page.items[0]?.status !== first.items[0].status ||
    !page.hasMore
  ) {
    throw new Error('Instances must be isolated');
  }
});
