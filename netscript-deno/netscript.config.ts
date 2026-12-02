import { defineConfig } from '@netscript/config';

export default defineConfig({
  name: 'netscript-deno',
  version: '1.0.0',
  paths: {
    services: 'services',
    apps: 'apps',
    contracts: 'contracts',
    plugins: 'plugins',
  },
  logging: {
    level: 'info',
    format: 'text',
  },
  aspire: {
    appHost: 'aspire/apphost.mts',
  },
  databases: {
    config: [],
  },
  plugins: [],
  gateway: { enabled: false },
  sdk: {},
  deploy: {},
});
