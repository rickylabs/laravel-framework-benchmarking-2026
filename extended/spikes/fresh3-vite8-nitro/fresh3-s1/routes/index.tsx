import { page } from "./$index.ts";
import { PageHeader } from "@app/components/ui/mod.ts";
import { SEEDED_CHIRPS } from "@app/lib/chirps.ts";
import ChirpFeed from "./(_islands)/ChirpFeed.tsx";

export default page(function HomePage() {
  return (
    <div class="workspace-page space-y-4">
      <PageHeader class="workspace-heading">
        <PageHeader.Layout>
          <PageHeader.Main>
            <PageHeader.Intro>
              <h1>Chirper Timeline</h1>
              <p>Deterministic 50-chirp Fresh 3 + Vite 8 + Nitro v3 SSR timeline with island filtering and live SSE.</p>
            </PageHeader.Intro>
          </PageHeader.Main>
        </PageHeader.Layout>
      </PageHeader>
      <ChirpFeed initialChirps={SEEDED_CHIRPS} />
    </div>
  );
});
