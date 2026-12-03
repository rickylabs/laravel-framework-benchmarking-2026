import { createStageB2S8App } from './api-s8.ts';
import { createStageB2S10App } from './api-s10.ts';
import { createStageB2S2App } from './api-s2.ts';

const track = (Deno.env.get('SPIKE_TRACK') ?? 's8').toLowerCase();
const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);

const app = track === 's10'
  ? await createStageB2S10App()
  : track === 's2'
  ? await createStageB2S2App()
  : await createStageB2S8App();

const server = Deno.serve({ port, hostname: '0.0.0.0' }, app.handler);

const shutdown = async () => {
  await server.shutdown();
  await app.dispose();
  Deno.exit(0);
};

Deno.addSignalListener('SIGTERM', shutdown);
Deno.addSignalListener('SIGINT', shutdown);
