import '@netscript/sdk/cache';
import { defineFreshApp } from '@netscript/fresh/server';
import type { State } from '@app/utils.ts';

export const app = defineFreshApp<State>({
  name: 'chirper-web',
  middleware: [
    async (ctx) => {
      const response = await ctx.next();
      const pathname = ctx.url.pathname;
      if (pathname.startsWith('/assets/')) {
        const headers = new Headers(response.headers);
        if (!headers.has('cache-control')) {
          headers.set('cache-control', 'public, max-age=3600, immutable');
        }
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      if (pathname === '/' && response.status === 200) {
        const headers = new Headers(response.headers);
        headers.set('cache-control', 'no-cache');
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    },
  ],
});
