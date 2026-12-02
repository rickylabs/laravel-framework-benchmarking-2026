import { page } from 'fresh';
import { Badge, Button, Card, PageHeader } from '@app/components/ui/mod.ts';
import { getSeededChirpById, type S1Chirp } from '@app/lib/chirps.ts';
import { define } from '@app/utils.ts';

interface ChirpDetailData {
  readonly chirp: S1Chirp;
}

export const handler = define.handlers<ChirpDetailData>({
  GET(ctx) {
    const id = Number(ctx.params.id);
    const chirp = getSeededChirpById(id);
    if (!chirp) {
      return new Response(
        '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Chirp Not Found</title></head><body><main><h1>Chirp not found</h1><p>No chirp found for requested id.</p><a href="/">Back to timeline</a></main></body></html>',
        {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      );
    }
    return page({ chirp });
  },
});

export default define.page<typeof handler>(function ChirpDetailPage({ data }) {
  const { chirp } = data;
  return (
    <div class='workspace-page space-y-4'>
      <PageHeader class='workspace-heading'>
        <PageHeader.Layout>
          <PageHeader.Main>
            <PageHeader.Intro>
              <h1>{chirp.text}</h1>
              <p>Posted by {chirp.author}</p>
            </PageHeader.Intro>
          </PageHeader.Main>
          <PageHeader.Actions>
            <Button type='link' href='/' variant='outline'>Back to timeline</Button>
          </PageHeader.Actions>
        </PageHeader.Layout>
      </PageHeader>
      <Card>
        <div class='p-4 space-y-2 text-ns-fg'>
          <div class='flex items-center gap-2'>
            <Badge variant='secondary'>ID #{chirp.id}</Badge>
            <span>Author: {chirp.author}</span>
          </div>
          <p>{chirp.text}</p>
        </div>
      </Card>
    </div>
  );
});
