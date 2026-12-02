/** Instance-owned memory repository populated from the same sample as database seeds. */
import type { S10ValidationListItemV1 } from '@wave3-chirper/contracts';
import type { S10ValidationRepository } from '../application/s-10-validation.ts';
import { createSampleRecords } from './sample-records.ts';

export function createMemoryS10ValidationRepository(): S10ValidationRepository {
  const records: S10ValidationListItemV1[] = createSampleRecords().map((row, index) => ({
    ...row,
    id: index + 1,
    summary: `Workspace record owned by ${row.ownerName}.`,
  }));
  return {
    list(query) {
      const filtered = records.filter((record) =>
        (!query.search ||
          [record.reference, record.name, record.ownerName, record.ownerEmail].some((value) =>
            value.toLowerCase().includes(query.search!)
          )) && (!query.status || record.status === query.status)
      );
      const direction = query.sortOrder === 'asc' ? 1 : -1;
      filtered.sort((a, b) => {
        const left = a[query.sortBy];
        const right = b[query.sortBy];
        return direction * (left < right ? -1 : left > right ? 1 : a.id - b.id);
      });
      return Promise.resolve({
        items: filtered.slice(query.offset, query.offset + query.limit).map((record) => ({
          ...record,
        })),
        total: filtered.length,
      });
    },
    updateStatus(id, status, summary) {
      const record = records.find((entry) => entry.id === id);
      if (!record) return Promise.resolve(null);
      record.status = status;
      record.summary = summary;
      record.updatedAt = new Date().toISOString();
      return Promise.resolve({ ...record });
    },
  };
}
