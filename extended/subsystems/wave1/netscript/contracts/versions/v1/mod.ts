/**
 * @module contracts/versions/v1
 *
 * Version 1 contract definitions.
 *
 * Each service exposes its surface through this aggregate so that
 * generated clients and service routers reference `v1.<service>...`
 * without knowing how the contract file is laid out.
 */

import { S4QueuesContractV1, S4QueuesV1 } from './s4-queues.contract.ts';
import { S5WorkersContractV1, S5WorkersV1 } from './s5-workers.contract.ts';
import { S7StreamsContractV1, S7StreamsV1 } from './s7-streams.contract.ts';
import { S9OrmContractV1, S9OrmV1 } from './s9-orm.contract.ts';

export { S4QueuesContractV1, S5WorkersContractV1, S7StreamsContractV1, S9OrmContractV1 };
export type * from './s4-queues.contract.ts';
export type * from './s5-workers.contract.ts';
export type * from './s7-streams.contract.ts';
export type * from './s9-orm.contract.ts';

export const v1 = {
  s4Queues: S4QueuesV1,
  s5Workers: S5WorkersV1,
  s7Streams: S7StreamsV1,
  s9Orm: S9OrmV1,
};
