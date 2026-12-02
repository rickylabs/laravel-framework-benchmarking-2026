import { assertEquals } from '@std/assert';
import { createService } from '@netscript/service';
import { createMemoryChirpsRepository } from '../adapters/memory-chirps-repository.ts';
import { createRouter } from '../router.ts';

function createTestApp() {
  const router = createRouter(createMemoryChirpsRepository());
  return createService(router, { name: 'chirper', version: '1.0.0' })
    .withOpenAPI({ title: 'Chirper API' })
    .withDocs()
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc' })
    .withHealth()
    .route('get', '/up', (c) => c.text('ok', 200))
    .build();
}

Deno.test('Chirper /up, feed pagination, detail, and 404 match k6/benchmark.js contract', async () => {
  const app = createTestApp();

  const upRes = await app.fetch(new Request('http://localhost/up'));
  assertEquals(upRes.status, 200);
  assertEquals(await upRes.text(), 'ok');

  const page1Res = await app.fetch(new Request('http://localhost/api/v1/chirps'));
  assertEquals(page1Res.status, 200);
  const page1 = await page1Res.json();
  assertEquals(page1.count, 200);
  assertEquals(page1.next, '/api/v1/chirps?page=2');
  assertEquals(page1.previous, null);
  assertEquals(page1.results.length, 50);
  assertEquals(page1.results[0].id, 200);
  assertEquals(page1.results[0].text, 'Chirp 200');
  assertEquals(page1.results[0].author_id, 10);
  assertEquals(page1.results[0].author.username, 'author10');
  assertEquals(page1.results[49].id, 151);

  const page2Res = await app.fetch(new Request('http://localhost/api/v1/chirps?page=2'));
  assertEquals(page2Res.status, 200);
  const page2 = await page2Res.json();
  assertEquals(page2.next, '/api/v1/chirps?page=3');
  assertEquals(page2.previous, '/api/v1/chirps?page=1');
  assertEquals(page2.results.length, 50);
  assertEquals(page2.results[0].id, 150);

  const detailRes = await app.fetch(new Request('http://localhost/api/v1/chirps/200'));
  assertEquals(detailRes.status, 200);
  const detail = await detailRes.json();
  assertEquals(detail.id, 200);
  assertEquals(detail.author.username, 'author10');

  const missingRes = await app.fetch(new Request('http://localhost/api/v1/chirps/999999'));
  assertEquals(missingRes.status, 404);

  const outOfRangePageRes = await app.fetch(new Request('http://localhost/api/v1/chirps?page=99'));
  assertEquals(outOfRangePageRes.status, 404);

  const invalidIdRes = await app.fetch(new Request('http://localhost/api/v1/chirps/abc'));
  assertEquals(invalidIdRes.status, 400);

  const openApiRes = await app.fetch(new Request('http://localhost/api/openapi.json'));
  assertEquals(openApiRes.status, 200);
  const spec = await openApiRes.json();
  assertEquals(Boolean(spec.paths?.['/chirps']), true);
  assertEquals(Boolean(spec.paths?.['/chirps/{id}']), true);
});
