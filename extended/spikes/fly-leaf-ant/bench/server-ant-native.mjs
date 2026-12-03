import { createBenchHandler } from './shared-handler.mjs';

const port = Number(process.env.PORT ?? '8000');
const label = 'ant-native';
const handler = await createBenchHandler({ runtimeLabel: label, zodValidate: null });

Ant.serve({ port, hostname: '0.0.0.0', fetch: handler });
console.log(JSON.stringify({ ready: true, runtime: label, antVersion: Ant.version, port }));
