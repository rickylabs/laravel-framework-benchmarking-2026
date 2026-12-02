/**
 * `/health` route — local liveness and explicit dependency status for netscript-deno-web.
 *
 * The Aspire AppHost probes this route to decide whether the app is healthy, and its
 * probe sends no `Accept` header — so it takes the server-rendered branch below and a
 * broken SSR pipeline shows up as `Unhealthy` rather than as a green resource that
 * returns 500 to every request. No-Accept/wildcard probes never call dependencies.
 * Explicit HTML status pages and JSON clients receive the full dependency report.
 */
import HealthView from './(_components)/health-view.tsx';
import { buildLivenessPayload, buildPayload, toHealthRouteData } from './(_shared)/health.ts';
import { appRoutes } from '@app/router.ts';
import { definePage } from '@app/utils.ts';

export const healthPage = definePage()
  .withRoute(appRoutes.health)
  .withMeta(() => ({
    title: 'netscript-deno — health',
    description: 'Liveness route for the netscript-deno-web app.',
  }))
  .withLayer(
    'panel',
    HealthView,
    (ctx) => toHealthRouteData(ctx.data) ?? { payload: buildLivenessPayload('netscript-deno-web') },
  )
  .withLayout((slots) => slots.panel())
  .withHandler('GET', async (ctx) => {
    const accept = ctx.req.headers.get('accept') ?? '';
    if (accept.includes('application/json') && !accept.includes('text/html')) {
      return Response.json(await buildPayload('netscript-deno-web', ctx.req));
    }

    const payload = accept.includes('text/html')
      ? await buildPayload('netscript-deno-web', ctx.req)
      : buildLivenessPayload('netscript-deno-web');
    return { data: { payload } };
  })
  .build();

export const { handler, default: page } = healthPage;
export { page as default };
