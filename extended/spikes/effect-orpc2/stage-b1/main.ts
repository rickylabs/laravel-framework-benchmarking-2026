import { createStageB1S8App } from './server-s8.ts';
import { createStageB1S10App } from './server-s10.ts';
import { createStageB1S2App } from './server-s2.ts';

const track = (Deno.env.get('SPIKE_TRACK') ?? 's8').toLowerCase();
const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);

const app = track === 's10'
  ? await createStageB1S10App()
  : track === 's2'
  ? await createStageB1S2App()
  : await createStageB1S8App();

const server = Deno.serve({ port, hostname: '0.0.0.0' }, app.handler);

const shutdown = async () => {
  await server.shutdown();
  await app.dispose();
  Deno.exit(0);
};

Deno.addSignalListener('SIGTERM', shutdown);
Deno.addSignalListener('SIGINT', shutdown);
