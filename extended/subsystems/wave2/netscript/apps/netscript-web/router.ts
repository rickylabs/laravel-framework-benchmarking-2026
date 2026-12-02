import { createRouteReference } from '@netscript/fresh/route';
import { routePatterns } from './.generated/manifest.ts';
import { routes as generatedRoutes } from './.generated/routes.ts';

/**
 * App-local route entrypoint.
 *
 * Route consumers should import from this stable module instead of reaching into
 * the generated files directly.
 */
export { routePatterns };

export const routes = {
  ...generatedRoutes,
  examples: {
    ...generatedRoutes.examples,
    telemetry: createRouteReference('/examples/telemetry', {
      id: 'examples.telemetry',
      kind: 'page',
    }),
  },
} as const;

export const appRoutes = {
  home: routes.$route,
  dashboard: routes.dashboard.$route,
  records: routes.records.$route,
  record: routes.records.$id.$route,
  settings: routes.settings.$route,
  signIn: routes.signIn.$route,
  health: routes.health.$route,
  examples: routes.examples.$route,
  serviceExample: routes.examples.$route,
  crudExample: routes.examples.crud.$route,
  order: generatedRoutes.examples.orders.$id.$route,
  telemetryExample: routes.examples.telemetry,
  design: routes.design.$route,
  designTokens: createRouteReference('/design/tokens', {
    id: 'design.tokens',
    kind: 'page',
  }),
  designComponents: createRouteReference('/design/components', {
    id: 'design.components',
    kind: 'page',
  }),
  designComposition: createRouteReference('/design/composition', {
    id: 'design.composition',
    kind: 'page',
  }),
} as const;

export const appRouter = {
  routePatterns,
  routes,
  appRoutes,
} as const;

export type AppRouter = typeof appRouter;
