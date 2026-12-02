import { notFound } from "next/navigation";
import { getChirpById } from "@/lib/chirps";

export const dynamic = "force-dynamic";

export default async function ChirpDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const parsed = Number.parseInt(id, 10);
  const chirp = Number.isSafeInteger(parsed) && String(parsed) === id
    ? getChirpById(parsed)
    : null;

  if (!chirp) {
    notFound();
  }

  return (
    <>
      <header>
        <h1>{chirp.text}</h1>
        <p>
          <a href="/">Back to feed</a>
        </p>
      </header>
      <main>
        <article className="chirp-card">
          <div>
            <strong>{chirp.text}</strong>
            <p className="chirp-meta">Author: {chirp.author}</p>
            <p className="chirp-meta">Chirp ID: #{chirp.id}</p>
          </div>
        </article>
      </main>
    </>
  );
}
