import { createDb } from './psl/db.ts';

const db = createDb('postgresql://bench:bench@localhost:5432/bench', 20);

const w1Plan = db.orm.public.Chirp.where({ id: 42 }).include('author').prepared.first().plan;
const w2CountPlan = db.sql.public.chirps.select('cnt', (_f, fns) => fns.count()).build();
const w2PagePlan = db.orm.public.Chirp
  .include('author')
  .orderBy((c) => c.id.desc())
  .limit(50)
  .offset(0)
  .prepared.all().plan;

const w3OrmRawFilterPlan = db.orm.public.Chirp
  .where((c, { fns }) =>
    fns.raw`${c.attributes} @> '{"category":"tech"}'::jsonb AND (${c.attributes}->>'priority')::int >= 3`.returns('pg/bool@1')
  )
  .include('author')
  .orderBy((c) => c.id.desc())
  .limit(50)
  .prepared.all().plan;

const w3RawSqlPlan = db.raw.sql`
  SELECT c.id, c.text, c.author_id, c.attributes, c.counter, c.created_at, a.name AS author_name
  FROM chirps c
  JOIN authors a ON a.id = c.author_id
  WHERE c.attributes @> ${JSON.stringify({ category: 'tech' })}::jsonb
    AND (c.attributes->>'priority')::int >= ${3}
  ORDER BY c.id DESC
  LIMIT 50
`.returnsRow({
  id: 'pg/int4@1',
  text: 'pg/text@1',
  author_id: 'pg/int4@1',
  attributes: 'pg/jsonb@1',
  counter: 'pg/int4@1',
  created_at: 'pg/timestamptz-date@1',
  author_name: 'pg/text@1',
}).build();

const sampleRows = Array.from({ length: 3 }, (_, i) => ({
  text: `bulk-${i}`,
  author_id: 1,
  attributes: { category: 'tech', priority: 4, tags: ['spike'] },
  counter: 0,
}));
const w4SqlInsertPlan = db.sql.public.chirps.insert(sampleRows).build();
const w4SqlInsertReturningPlan = db.sql.public.chirps.insert(sampleRows).returning('id').build();
const w5ForUpdatePlan = db.orm.public.Chirp.where({ id: 1 }).forUpdate().prepared.first().plan;

export function dumpPlans(): Record<string, unknown> {
  return {
    w1: db.toSql(w1Plan),
    w2Count: db.toSql(w2CountPlan),
    w2Page: db.toSql(w2PagePlan),
    w3OrmRawFilter: db.toSql(w3OrmRawFilterPlan),
    w3RawSql: db.toSql(w3RawSqlPlan),
    w4SqlInsert: db.toSql(w4SqlInsertPlan),
    w4SqlInsertReturning: db.toSql(w4SqlInsertReturningPlan),
    w5ForUpdate: db.toSql(w5ForUpdatePlan),
  };
}

if (import.meta.main) {
  console.log(JSON.stringify(dumpPlans(), null, 2));
}
