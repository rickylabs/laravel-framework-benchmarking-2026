import { createDb } from './psl/db.ts';
import { createDirectDb } from './ts/db-direct.ts';

const db = createDb('postgresql://bench:bench@localhost:5432/bench', 20);
const directDb = createDirectDb('postgresql://bench:bench@localhost:5432/bench', 20);

export function dumpDirectPlan(): unknown {
  return {
    pslW1: db.toSql(db.orm.public.Chirp.where({ id: 42 }).include('author').prepared.first().plan),
    directW1: directDb.toSql(
      directDb.orm.public.Chirp.where({ id: 42 }).include('author').prepared.first().plan,
    ),
  };
}

if (import.meta.main) {
  console.log(JSON.stringify(dumpDirectPlan(), null, 2));
}
