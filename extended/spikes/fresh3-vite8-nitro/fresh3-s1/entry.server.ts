import { App } from "fresh";

export const app = new App();

app.use(async (ctx) => {
  const response = await ctx.next();
  const pathname = ctx.url.pathname;
  if (pathname === "/" && response.status === 200) {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-cache");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
});
