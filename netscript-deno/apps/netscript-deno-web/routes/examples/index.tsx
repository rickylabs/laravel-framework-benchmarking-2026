import ExamplesView from './(_components)/examples-view.tsx';
import { appRoutes } from '@app/router.ts';
import { definePage } from '@app/utils.ts';

export const examplesPage = definePage().withRoute(appRoutes.examples)
  .withMeta(() => ({
    title: 'netscript-deno — Examples',
    description: 'Reference routes generated for this application.',
  }))
  .withLayer('examples', ExamplesView, () => ({
    canonicalHref: undefined,
    examples: [
      {
        title: 'Typed route reference',
        href: appRoutes.order.href({ path: { id: 'route-reference' } }),
        description: 'A dynamic route parameter, not a business record.',
        status: 'Reference',
        owner: 'app',
      },
    ],
  })).withLayout((slots) => slots.examples()).build();
export const { default: page } = examplesPage;
export { page as default };
