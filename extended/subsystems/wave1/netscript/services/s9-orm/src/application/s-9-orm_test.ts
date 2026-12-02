import { createS9OrmApplication } from './s-9-orm.ts';
import { createMemoryS9OrmRepository } from '../adapters/memory-s-9-orm-repository.ts';

Deno.test('s9-orm use-cases page, search and update instance-owned records', async () => {
  const application = createS9OrmApplication(createMemoryS9OrmRepository());
  const query = { offset: 0, limit: 1, search: ' INTEGRATION ' };
  const first = await application.list(query);
  if (first.items.length !== 1 || first.total !== 5 || !first.hasMore) {
    throw new Error('Unexpected searched page');
  }
  const updated = await application.updateStatus({ id: first.items[0].id, status: 'cancelled' });
  if (!updated || updated.status !== 'cancelled' || first.items[0].status !== 'awaiting_payment') {
    throw new Error('Repository must return snapshots');
  }
  const fresh = createS9OrmApplication(createMemoryS9OrmRepository());
  // Check the mutated record in a new instance, not an unrelated newest seed row.
  const page = await fresh.list(query);
  if (
    page.items[0]?.id !== first.items[0].id || page.items[0]?.status !== first.items[0].status ||
    !page.hasMore
  ) {
    throw new Error('Instances must be isolated');
  }
});
