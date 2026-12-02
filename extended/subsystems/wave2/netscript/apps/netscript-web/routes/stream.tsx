import { Deferred } from '@netscript/fresh/defer';
import { createStreamingResponse } from '@netscript/fresh/server';
import { delay } from '@std/async';
import { type S1Chirp, SEEDED_CHIRPS } from '@app/lib/chirps.ts';
import { define } from '@app/utils.ts';

function parseDelayMs(url: URL): number {
  const raw = url.searchParams.get('delayMs') ?? Deno.env.get('DEFER_DELAY_MS') ?? '150';
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 150;
}

async function loadDeferredActivity(delayMs: number): Promise<readonly S1Chirp[]> {
  if (delayMs > 0) {
    await delay(delayMs);
  }
  return SEEDED_CHIRPS.slice(0, 5);
}

export const handler = define.handlers({
  GET(ctx) {
    const delayMs = parseDelayMs(ctx.url);
    const activityPromise = loadDeferredActivity(delayMs);

    return createStreamingResponse(
      <html lang='en'>
        <head>
          <meta charSet='utf-8' />
          <meta name='viewport' content='width=device-width, initial-scale=1.0' />
          <meta
            name='description'
            content='Progressive HTML streaming Chirper activity view with @netscript/fresh/defer.'
          />
          <title>Chirper Stream — NetScript Fresh 2</title>
          <style>
            {`body{font-family:system-ui,-apple-system,sans-serif;background:#ffffff;color:#202020;margin:0;padding:1.5rem;line-height:1.5}header,main{max-width:48rem;margin:0 auto}a{color:#202020}`}
          </style>
        </head>
        <body>
          <header>
            <nav aria-label='Stream navigation'>
              <a href='/'>Back to timeline</a>
            </nav>
          </header>
          <main data-testid='stream-shell'>
            <h1>Chirper Activity Stream</h1>
            <p>Initial shell streamed immediately; deferred activity resolves asynchronously.</p>
            <Deferred
              promise={activityPromise}
              fallback={<p data-testid='stream-loading'>Loading recent activity...</p>}
            >
              {(recent) => (
                <section data-testid='deferred-activity'>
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
  },
});
