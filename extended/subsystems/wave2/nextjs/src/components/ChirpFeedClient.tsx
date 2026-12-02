"use client";

import { useEffect, useMemo, useState } from "react";
import type { LiveChirpEvent } from "@/lib/events-bus";
import type { SeededChirp } from "@/lib/chirps";

interface ChirpFeedClientProps {
  initialChirps: readonly SeededChirp[];
}

export function ChirpFeedClient({ initialChirps }: ChirpFeedClientProps) {
  const [query, setQuery] = useState("");
  const [liveEvents, setLiveEvents] = useState<LiveChirpEvent[]>([]);
  const [hydrated, setHydrated] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return initialChirps;
    }
    return initialChirps.filter(
      (c) =>
        c.text.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q),
    );
  }, [initialChirps, query]);

  useEffect(() => {
    setHydrated(true);
    const es = new EventSource("/events");
    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as LiveChirpEvent;
        if (parsed && typeof parsed.text === "string") {
          setLiveEvents((prev) => [...prev, parsed]);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };
    return () => {
      es.close();
    };
  }, []);

  return (
    <div data-hydrated={hydrated ? "true" : "false"}>
      <section aria-label="Feed filter controls" className="controls">
        <label htmlFor="chirp-filter">Filter chirps</label>
        <input
          id="chirp-filter"
          data-testid="filter-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search text or author"
        />
        <span className="count-badge">
          Visible:{" "}
          <strong data-testid="visible-count">{filtered.length}</strong>
        </span>
      </section>

      <section aria-labelledby="live-feed-heading">
        <h2 id="live-feed-heading">Live Stream Feed</h2>
        <ul data-testid="live-feed" className="live-feed" aria-live="polite">
          {liveEvents.map((ev) => (
            <li key={ev.seq} className="chirp-card">
              <span>{ev.text}</span>
              <span className="chirp-meta">{ev.author}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="chirps-heading">
        <h2 id="chirps-heading">Recent Chirps</h2>
        <ul data-testid="chirp-list" className="chirp-list">
          {filtered.map((chirp) => (
            <li key={chirp.id} data-testid="chirp-item" className="chirp-card">
              <div>
                <strong>{chirp.text}</strong>{" "}
                <span className="chirp-meta">by {chirp.author}</span>
              </div>
              <a href={`/chirps/${chirp.id}`}>View #{chirp.id}</a>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
