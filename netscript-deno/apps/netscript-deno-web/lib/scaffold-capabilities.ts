// Server-only: project configuration and filesystem paths never enter island props.
import { findWorkspaceRoot } from '@netscript/config';
import { join } from 'node:path';
import { z } from 'zod';
import {
  capabilityCommands,
  type ScaffoldCapability,
  type ScaffoldRecords,
} from './scaffold-contract.ts';
import { probeScaffoldPlugin } from './scaffold-plugin-capabilities.ts';

const resourceSchema = z.object({
  Enabled: z.boolean().optional(),
  PluginReferences: z.array(z.string()).optional(),
});
const settingsSchema = z.object({
  NetScript: z.object({
    Services: z.record(z.string(), resourceSchema).default({}),
    Plugins: z.record(z.string(), resourceSchema).default({}),
    Apps: z.record(z.string(), resourceSchema).default({}),
  }).default({ Services: {}, Plugins: {}, Apps: {} }),
});
const linkingSchema = z.object({
  canonicalName: z.string(),
  resourceConfigKey: z.string(),
  consumers: z.object({ apps: z.array(z.string()).default([]) }).optional(),
});
const manifestSchema = z.object({
  linking: linkingSchema.optional(),
  officialSource: z.object({ canonicalName: z.string(), serviceConfigKey: z.string().optional() })
    .optional(),
});
const labels = {
  service: 'Records',
  auth: 'Sign-in',
  workers: 'Background work',
  streams: 'Activity',
  ai: 'AI',
} as const;
const descriptions = {
  auth: 'Connect an identity provider to sign in.',
  workers: 'Run jobs outside the request.',
  streams: 'Follow changes as they happen.',
  ai: 'Connect models and tools to your workspace.',
} as const;

/** Read the persisted install identity; directory names alone never identify plugins. */
export async function readScaffoldPluginIdentities(root: string) {
  const installed = new Map<string, { name: string; apps: readonly string[] }>();
  for (const parent of [root, join(root, 'plugins')]) {
    try {
      for await (const entry of Deno.readDir(parent)) {
        if (!entry.isDirectory || entry.name.startsWith('.')) continue;
        try {
          const manifest = manifestSchema.parse(
            JSON.parse(await Deno.readTextFile(join(parent, entry.name, 'scaffold.plugin.json'))),
          );
          const identity = manifest.linking ??
            (manifest.officialSource
              ? {
                canonicalName: manifest.officialSource.canonicalName,
                resourceConfigKey: manifest.officialSource.serviceConfigKey ?? entry.name,
              }
              : undefined);
          if (identity) {
            installed.set(identity.canonicalName, {
              name: identity.resourceConfigKey,
              apps: manifest.linking?.consumers?.apps ?? [],
            });
          }
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return installed;
}

/** Configuration mode reads local topology only; live mode also checks supported runtime surfaces. */
export async function readScaffoldCapabilities(
  request?: Request,
  records?: ScaffoldRecords,
  mode: 'live' | 'configuration' = 'live',
): Promise<readonly ScaffoldCapability[]> {
  try {
    const root = await findWorkspaceRoot(Deno.cwd());
    const settings = settingsSchema.parse(
      JSON.parse(await Deno.readTextFile(join(root, 'appsettings.json'))),
    );
    const services = Object.entries(settings.NetScript.Services).filter(([, entry]) =>
      entry.Enabled !== false
    );
    const service = services.find(([name]) => name === 'users') ?? services[0];
    const capabilities: ScaffoldCapability[] = [{
      id: 'service',
      label: labels.service,
      state: records?.state ??
        (service ? mode === 'configuration' ? 'configured' : 'installed-unwired' : 'absent'),
      description: records?.message ??
        (service && mode === 'configuration'
          ? `The ${service[0]} service is configured. Open Records to check availability.`
          : service
          ? `Connect the ${service[0]} typed client to a resource page.`
          : 'Add a service to start working with records.'),
      command: mode === 'configuration' && service
        ? undefined
        : records
        ? records.command
        : service
        ? `netscript generate resource ${service[0]} --app netscript-deno-web --client ${
          service[0]
        } --procedure list`
        : capabilityCommands.service,
    }];
    const installed = await readScaffoldPluginIdentities(root);
    const appRefs = settings.NetScript.Apps['netscript-deno-web']?.PluginReferences;
    const plugins = await Promise.all(
      (['auth', 'workers', 'streams', 'ai'] as const).map(
        async (id): Promise<ScaffoldCapability> => {
          const identity = installed.get(id);
          const resource = identity ? settings.NetScript.Plugins[identity.name] : undefined;
          const scoped = identity &&
            (!identity.apps.length || identity.apps.includes('netscript-deno-web')) &&
            (id === 'ai' || appRefs?.includes(identity.name) || appRefs?.includes(id));
          if (!identity || resource?.Enabled === false) {
            return {
              id,
              label: labels[id],
              state: 'absent',
              description: resource?.Enabled === false
                ? 'This capability is disabled in the workspace configuration.'
                : descriptions[id],
              command: resource?.Enabled === false
                ? 'netscript plugin doctor'
                : capabilityCommands[id],
            };
          }
          if (identity && !scoped) {
            return {
              id,
              label: labels[id],
              state: 'installed-unwired',
              description: 'Installed, but not linked to this application.',
              command: 'netscript plugin doctor',
            };
          }
          if (id === 'auth') {
            let authRoute = false;
            try {
              authRoute = (await Deno.stat(join(Deno.cwd(), 'routes/auth/[action].ts'))).isFile;
            } catch (error) {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
            }
            return {
              id,
              label: labels[id],
              state: authRoute && resource ? 'ready' : 'installed-unwired',
              description: authRoute && resource
                ? 'Continue with your configured identity provider.'
                : 'The authentication route is not connected to this app.',
              command: authRoute && resource ? undefined : 'netscript plugin doctor',
            };
          }
          if (!resource && id !== 'ai') {
            return {
              id,
              label: labels[id],
              state: 'installed-unwired',
              description: 'Installed, but its runtime resource is not configured.',
              command: 'netscript plugin doctor',
            };
          }
          if (id === 'streams' && !service?.[1].PluginReferences?.includes(identity.name)) {
            return {
              id,
              label: labels[id],
              state: 'installed-unwired',
              description:
                'Record activity is not linked from the record service to this stream resource.',
              command: 'netscript plugin doctor',
            };
          }
          if (mode === 'configuration') {
            return {
              id,
              label: labels[id],
              state: 'configured',
              description:
                'Configured for this application. Open Overview or System health to check availability.',
            };
          }
          return {
            id,
            label: labels[id],
            ...await probeScaffoldPlugin(id, identity.name, request, root),
          };
        },
      ),
    );
    return [...capabilities, ...plugins];
  } catch (error) {
    console.error('Workspace capability read failed', error);
    return (['service', 'auth', 'workers', 'streams', 'ai'] as const).map((id) => ({
      id,
      label: labels[id],
      state: 'unavailable',
      description:
        'Workspace configuration is unavailable. Try again after checking the server configuration.',
    }));
  }
}
