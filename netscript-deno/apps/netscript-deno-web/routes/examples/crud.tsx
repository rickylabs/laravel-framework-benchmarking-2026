import CrudExampleView from './(_components)/crud-view.tsx';
import { appRoutes, routes } from '@app/router.ts';
import { definePage } from '@app/utils.ts';

export const crudExamplePage = definePage()
  .withRoute(routes.examples.crud.$route)
  .withMeta(() => ({
    title: 'netscript-deno — directory pattern demo',
    description: 'Empty table reference. Open Records for connected service data.',
  }))
  .withLayer('crud', CrudExampleView, () => ({
    records: [] as const,
    serviceHref: undefined,
    recordsHref: appRoutes.records.href(),
  }))
  .withLayout((slots) => slots.crud())
  .build();

export const { default: page } = crudExamplePage;
export { page as default };
