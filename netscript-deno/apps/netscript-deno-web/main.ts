import '@netscript/sdk/cache';

/**
 * NetscriptDenoWeb — Fresh application entry point.
 *
 * Uses `defineFreshApp` from `@netscript/fresh/server` so that the
 * baseline bootstrap (static files, fs routes) is framework-managed and
 * consistent with every other NetScript Fresh app. See
 * `apps/playground/main.ts` in the reference monorepo for the same
 * pattern in production use.
 */

import { defineFreshApp } from '@netscript/fresh/server';
import type { State } from '@app/utils.ts';

export const app = defineFreshApp<State>({ name: 'netscript-deno-web' });

// Startup banner — visible in `aspire start` console logs and local `deno task dev`.
const port = parseInt(Deno.env.get('PORT') || '60873');
const mode = Deno.env.get('MODE') ?? 'development';

console.log(`[netscript-deno-web] starting — ${mode}`);
console.log(`[netscript-deno-web] listening on http://localhost:${port}`);
console.log(`[netscript-deno-web] health at http://localhost:${port}/health`);
