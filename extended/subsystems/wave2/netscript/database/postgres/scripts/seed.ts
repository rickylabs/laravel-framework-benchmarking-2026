/**
 * Seed script for the scaffolded database workspace.
 *
 * @module
 */

import { fromFileUrl } from '@std/path';
import { db } from '../mod.ts';

const SAMPLE_RECORD_COUNT = 40;
// Bursts, quiet days and a busier recent month make the sample useful for time-series views.
const SAMPLE_DAY_OFFSETS = [
  0,
  0,
  1,
  2,
  2,
  2,
  4,
  5,
  6,
  6,
  9,
  10,
  12,
  12,
  13,
  16,
  17,
  17,
  19,
  20,
  21,
  21,
  22,
  25,
  27,
  29,
  31,
  33,
  33,
  36,
  38,
  40,
  42,
  45,
  45,
  48,
  50,
  54,
  57,
  59,
] as const;
const FIRST_REFERENCE = 10482;
const DAY_MS = 86400000;

/** Deterministic sample rows relative to a seed instant; amounts are signed minor units. */
export function createSampleRecords(anchor: Date = new Date()) {
  const statuses = [
    'paid',
    'awaiting_payment',
    'shipped',
    'pending',
    'refunded',
    'cancelled',
  ] as const;
  const owners = [
    ['Maya Rossi', 'maya.rossi@example.com'],
    ['Jonas Weber', 'jonas.weber@example.com'],
    ['Aiko Tanaka', 'aiko.tanaka@example.com'],
    ['Lucas Martin', 'lucas.martin@example.com'],
    ['Priya Shah', 'priya.shah@example.com'],
  ] as const;
  const names = [
    'Launch checklist',
    'Integration review',
    'Workspace setup',
    'Quarterly review',
    'Support follow-up',
    'Delivery preparation',
    'Platform onboarding',
    'Account review',
  ] as const;
  const instant = anchor.getTime();
  if (!Number.isFinite(instant)) {
    throw new RangeError('Sample records require a valid seed instant');
  }
  const day = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
  return Array.from({ length: SAMPLE_RECORD_COUNT }, (_, index) => {
    const [ownerName, ownerEmail] = owners[index % owners.length]!;
    const status = statuses[index % statuses.length]!;
    const minutes = 20 * 60 + 37 - (index % 6) * 93;
    const createdAt = new Date(
      Math.min(instant, day - SAMPLE_DAY_OFFSETS[index]! * DAY_MS + minutes * 60000),
    ).toISOString();
    const value = 8990 + (index * 13751) % 180000;
    return {
      reference: `REC-${FIRST_REFERENCE - index}`,
      name: index === 0 ? 'Seed User' : names[index % names.length]!,
      ownerName,
      ownerEmail,
      status,
      amount: status === 'refunded' ? -value : status === 'cancelled' ? 0 : value,
      currency: 'USD',
      createdAt,
      updatedAt: createdAt,
    };
  });
}

if (import.meta.main) {
  const client = await db.getClient();
  try {
    // Insert oldest first so the generic CRUD page's ID-descending default also shows recent data.
    for (const row of createSampleRecords().toReversed()) {
      await client.user.upsert({
        where: { reference: row.reference },
        create: { ...row, createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt) },
        update: {},
      });
    }
    // Persist intent after successful writes; workers are not registered during DB CLI mode.
    const handoff = new URL('../../../.netscript/sample-seed.json', import.meta.url);
    await Deno.mkdir(new URL('./', handoff), { recursive: true });
    const pending = new URL('sample-seed.' + crypto.randomUUID() + '.tmp', handoff);
    try {
      await Deno.writeTextFile(
        pending,
        JSON.stringify({ version: 1, seedId: crypto.randomUUID() }),
        { createNew: true },
      );
      try {
        // Atomic, no-clobber publication: readers see one complete winning request.
        await Deno.link(fromFileUrl(pending), fromFileUrl(handoff));
      } catch (error) {
        if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      }
      const request = JSON.parse(await Deno.readTextFile(handoff));
      if (
        request?.version !== 1 || typeof request.seedId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          request.seedId,
        )
      ) {
        throw new Error('Invalid sample seed handoff; inspect .netscript/sample-seed.json.');
      }
    } finally {
      await Deno.remove(pending).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
    console.log('✅ Seeded 40 representative User records (existing references preserved).');
  } finally {
    await db.disconnect();
  }
}
