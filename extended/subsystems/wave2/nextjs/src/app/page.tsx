import { ChirpFeedClient } from "@/components/ChirpFeedClient";
import { SEEDED_CHIRPS } from "@/lib/chirps";

export const dynamic = "force-dynamic";

export default function HomePage() {
  return (
    <>
      <header>
        <h1>Chirper SSR Feed</h1>
        <p>
          Server-rendered 50-item feed with client hydration and live SSE
          updates.
        </p>
      </header>
      <main>
        <ChirpFeedClient initialChirps={SEEDED_CHIRPS} />
      </main>
    </>
  );
}
