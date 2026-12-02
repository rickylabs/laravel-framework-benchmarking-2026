import { createS2BffApplication } from './s-2-bff.ts';
import { createMemoryS2BffRepository } from '../adapters/memory-s-2-bff-repository.ts';

Deno.test('s2-bff use-cases page, search and update instance-owned records', async () => {
  const application = createS2BffApplication(createMemoryS2BffRepository());
  const query = { offset: 0, limit: 1, search: ' INTEGRATION ' };
  const first = await application.list(query);
  if (first.items.length !== 1 || first.total !== 5 || !first.hasMore) {
    throw new Error('Unexpected searched page');
  }
  const updated = await application.updateStatus({ id: first.items[0].id, status: 'cancelled' });
  if (!updated || updated.status !== 'cancelled' || first.items[0].status !== 'awaiting_payment') {
    throw new Error('Repository must return snapshots');
  }
  const fresh = createS2BffApplication(createMemoryS2BffRepository());
  // Check the mutated record in a new instance, not an unrelated newest seed row.
  const page = await fresh.list(query);
  if (
    page.items[0]?.id !== first.items[0].id || page.items[0]?.status !== first.items[0].status ||
    !page.hasMore
  ) {
    throw new Error('Instances must be isolated');
  }
});
