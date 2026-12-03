import process from "node:process";
import { serverFetch } from "nitro";
import { renderToString } from "preact-render-to-string";
import clientAssets from "./entry-client.tsx?assets=client";
import ssrAssets from "./entry-server.tsx?assets=ssr";
import { Badge, Breadcrumb, Button, Card, PageHeader, SidebarShell } from "@app/components/ui/mod.ts";
import { createStreamingResponse, Deferred } from "@app/lib/defer.tsx";
import { type S1Chirp, SEEDED_CHIRPS } from "@app/lib/chirps.ts";
import { appTheme } from "@app/lib/theme.ts";
import ChirpFeed from "./ChirpFeed.tsx";
import SidebarToggle from "./ui/SidebarToggle.tsx";
import ThemeToggle from "./ui/ThemeToggle.tsx";
import type { ComponentChildren } from "preact";

const THEME_INIT_SCRIPT =
  `(function(){var t;try{t=localStorage.getItem('ns-theme')}catch(e){}if(t!=='light'&&t!=='dark'){t='light'}document.documentElement.setAttribute('data-scheme',t)})()`;

function navIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z" />
    </svg>
  );
}

const navigation = [
  { href: "/", label: "Timeline" },
  { href: "/stream", label: "Activity Stream" },
];

function collectAssetsHtml() {
  const merged = clientAssets.merge(ssrAssets);
  const cssTags = merged.css
    .map((c) => `<link rel="stylesheet" href="${c.href}">`)
    .join("");
  const preloadTags = merged.js
    .map((j) => `<link rel="modulepreload" href="${j.href}">`)
    .join("");
  const entryTag = clientAssets.entry
    ? `<script type="module" src="${clientAssets.entry}"></script>`
    : "";
  return `${cssTags}${preloadTags}${entryTag}`;
}

function renderDocument(pathname: string, title: string, content: ComponentChildren, initialChirps?: readonly S1Chirp[]) {
  const current = navigation.find((item) => item.href === pathname)?.label ?? "Timeline";
  const bodyInner = renderToString(
    <SidebarShell
      pathname={pathname}
      contentId="workspace-content"
      navigation={[
        {
          label: "Chirper",
          items: navigation.map((item) => ({ ...item, icon: navIcon() })),
        },
      ]}
      brand={
        <a class="workspace-brand" href="/">
          <span class="workspace-mark" aria-hidden="true">
            N
          </span>
          Chirper
        </a>
      }
      topbarStart={
        <>
          <div data-island="sidebar-toggle" style={{ display: "contents" }}>
            <SidebarToggle />
          </div>
          <Breadcrumb items={[{ label: "Chirper", href: "/" }, { label: current }]} />
        </>
      }
      topbarEnd={
        <div data-island="theme-toggle" style={{ display: "contents" }}>
          <ThemeToggle />
        </div>
      }
      footer={
        <div class="ns-dashboard__sidebar-env">
          <span>{appTheme().label}</span>
        </div>
      }
    >
      {content}
    </SidebarShell>,
  );

  const dataScript = initialChirps
    ? `<script id="__INITIAL_CHIRPS__" type="application/json">${JSON.stringify(initialChirps)}</script>`
    : "";

  return `<!DOCTYPE html><html lang="en" data-theme="studio-utility" data-scheme="light" data-density="compact"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="description" content="Chirper timeline built on Nitro v3 + Vite 8 + Preact 11 Unified Single-Runtime SSR, island hydration, progressive streaming, and SSE live updates."><title>${title}</title><link rel="icon" href="data:,">${collectAssetsHtml()}<script>${THEME_INIT_SCRIPT}</script>${dataScript}</head><body><a href="#workspace-content" class="ns-skip-link">Skip to main content</a>${bodyInner}</body></html>`;
}

function parseDelayMs(url: URL): number {
  const raw = url.searchParams.get("delayMs") ?? process.env.DEFER_DELAY_MS ?? "150";
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 150;
}

async function loadDeferredActivity(delayMs: number): Promise<readonly S1Chirp[]> {
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return SEEDED_CHIRPS.slice(0, 5);
}

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;

    if (pathname === "/") {
      // Epic #823 Unified Single-Runtime: in-process SSR -> Nitro API zero-HTTP-hop call.
      const apiRes = await serverFetch("/api/chirps");
      const payload = (await apiRes.json()) as { chirps: readonly S1Chirp[] };
      const html = renderDocument(
        "/",
        "Chirper — Nitro v3 + Vite 8 + Preact 11",
        <div class="workspace-page space-y-4">
          <PageHeader class="workspace-heading">
            <PageHeader.Layout>
              <PageHeader.Main>
                <PageHeader.Intro>
                  <h1>Chirper Timeline</h1>
                  <p>
                    Deterministic 50-chirp Nitro v3 + Vite 8 + Preact 11 SSR timeline with zero-hop API fetch and live SSE.
                  </p>
                </PageHeader.Intro>
              </PageHeader.Main>
            </PageHeader.Layout>
          </PageHeader>
          <div data-island="chirp-feed" style={{ display: "contents" }}>
            <ChirpFeed initialChirps={payload.chirps} />
          </div>
        </div>,
        payload.chirps,
      );
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    if (pathname.startsWith("/chirps/")) {
      const id = pathname.slice("/chirps/".length);
      const apiRes = await serverFetch(`/api/chirps/${encodeURIComponent(id)}`);
      if (!apiRes.ok) {
        return new Response(
          '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Chirp Not Found</title></head><body><main><h1>Chirp not found</h1><p>No chirp found for requested id.</p><a href="/">Back to timeline</a></main></body></html>',
          {
            status: 404,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
      const chirp = (await apiRes.json()) as S1Chirp;
      const html = renderDocument(
        pathname,
        `${chirp.text} — Nitro v3 + Preact 11`,
        <div class="workspace-page space-y-4">
          <PageHeader class="workspace-heading">
            <PageHeader.Layout>
              <PageHeader.Main>
                <PageHeader.Intro>
                  <h1>{chirp.text}</h1>
                  <p>Posted by {chirp.author}</p>
                </PageHeader.Intro>
              </PageHeader.Main>
              <PageHeader.Actions>
                <Button type="link" href="/" variant="outline">
                  Back to timeline
                </Button>
              </PageHeader.Actions>
            </PageHeader.Layout>
          </PageHeader>
          <Card>
            <div class="p-4 space-y-2 text-ns-fg">
              <div class="flex items-center gap-2">
                <Badge variant="secondary">ID #{chirp.id}</Badge>
                <span>Author: {chirp.author}</span>
              </div>
              <p>{chirp.text}</p>
            </div>
          </Card>
        </div>,
      );
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (pathname === "/stream") {
      const delayMs = parseDelayMs(url);
      const activityPromise = loadDeferredActivity(delayMs);
      return createStreamingResponse(
        <html lang="en">
          <head>
            <meta charSet="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <meta
              name="description"
              content="Progressive HTML streaming Chirper activity view with Nitro v3 + Preact 11."
            />
            <title>Chirper Stream — Nitro v3 + Vite 8 + Preact 11</title>
            <style>
              {`body{font-family:system-ui,-apple-system,sans-serif;background:#ffffff;color:#202020;margin:0;padding:1.5rem;line-height:1.5}header,main{max-width:48rem;margin:0 auto}a{color:#202020}`}
            </style>
          </head>
          <body>
            <header>
              <nav aria-label="Stream navigation">
                <a href="/">Back to timeline</a>
              </nav>
            </header>
            <main data-testid="stream-shell">
              <h1>Chirper Activity Stream</h1>
              <p>Initial shell streamed immediately; deferred activity resolves asynchronously.</p>
              <Deferred
                promise={activityPromise}
                fallback={<p data-testid="stream-loading">Loading recent activity...</p>}
              >
                {(recent) => (
                  <section data-testid="deferred-activity">
                    <h2>Recent Activity ({recent.length})</h2>
                    <ul>
                      {recent.map((chirp) => (
                        <li key={chirp.id}>
                          {chirp.text} — {chirp.author}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </Deferred>
            </main>
          </body>
        </html>,
      );
    }

    return new Response("Not Found", { status: 404 });
  },
};
