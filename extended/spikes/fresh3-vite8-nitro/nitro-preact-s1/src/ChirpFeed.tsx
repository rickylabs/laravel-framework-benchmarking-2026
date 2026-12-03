import { useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Badge, Card, Input, Label } from "@app/components/ui/mod.ts";
import type { PublishedChirpEvent, S1Chirp } from "@app/lib/chirps.ts";

interface ChirpFeedProps {
  readonly initialChirps: readonly S1Chirp[];
}

export default function ChirpFeed({ initialChirps }: ChirpFeedProps) {
  const filter = useSignal("");
  const liveItems = useSignal<readonly PublishedChirpEvent[]>([]);

  useEffect(() => {
    const source = new EventSource("/events");
    source.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as PublishedChirpEvent;
        if (parsed && typeof parsed.text === "string") {
          liveItems.value = [...liveItems.value, parsed];
        }
      } catch {
        // Ignore non-JSON keepalive payloads.
      }
    };
    return () => {
      source.close();
    };
  }, []);

  const needle = filter.value.trim().toLowerCase();
  const visible =
    needle.length === 0
      ? initialChirps
      : initialChirps.filter(
          (chirp) =>
            chirp.text.toLowerCase().includes(needle) ||
            chirp.author.toLowerCase().includes(needle),
        );

  return (
    <section aria-label="Chirper timeline controls and feed" class="space-y-4">
      <Card>
        <div class="p-4 flex flex-wrap items-end justify-between gap-4">
          <div class="flex-1 min-w-[220px] space-y-1">
            <Label htmlFor="chirp-filter">Filter chirps</Label>
            <Input
              id="chirp-filter"
              data-testid="filter-input"
              type="search"
              value={filter.value}
              onInput={(event) => {
                filter.value = event.currentTarget.value;
              }}
              placeholder="Filter by text or author (e.g. author1)"
            />
          </div>
          <div class="flex items-center gap-2 text-sm text-ns-fg">
            <span>Visible chirps:</span>
            <Badge variant="secondary">
              <span data-testid="visible-count">{visible.length}</span>
            </Badge>
          </div>
        </div>
      </Card>

      <Card>
        <div class="p-4 space-y-2">
          <h2 class="text-base font-semibold text-ns-fg">Live Feed</h2>
          <div
            data-testid="live-feed"
            aria-live="polite"
            class="space-y-1 text-sm text-ns-fg min-h-[1.5rem]"
          >
            {liveItems.value.length === 0 ? (
              <span>Waiting for live chirps...</span>
            ) : (
              liveItems.value.map((item) => (
                <div key={item.seq} class="py-1 border-b border-ns-border">
                  <strong>{item.author}</strong>: {item.text} (#{item.seq})
                </div>
              ))
            )}
          </div>
        </div>
      </Card>

      <ul data-testid="chirp-list" class="space-y-2 list-none p-0 m-0">
        {visible.map((chirp) => (
          <li key={chirp.id} data-testid="chirp-item">
            <Card>
              <div class="p-3 flex items-center justify-between gap-4">
                <div class="space-y-1">
                  <p class="font-medium text-ns-fg">
                    <a href={`/chirps/${chirp.id}`} class="underline text-ns-fg">
                      {chirp.text}
                    </a>
                  </p>
                  <p class="text-sm text-ns-muted-fg">{chirp.author}</p>
                </div>
                <Badge variant="primary">#{chirp.id}</Badge>
              </div>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}
