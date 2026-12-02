/**
 * @module contracts/versions/v1
 *
 * Version 1 contract definitions.
 */

import { InternalBffContractV1 } from './internal-bff.contract.ts';
import { S2BffContractV1, S2BffV1 } from './s2-bff.contract.ts';
import { S8AuthContractV1, S8AuthV1 } from './s8-auth.contract.ts';

export { InternalBffContractV1, S2BffContractV1, S8AuthContractV1 };
export type * from './internal-bff.contract.ts';
export type * from './s2-bff.contract.ts';
export type * from './s8-auth.contract.ts';

export const v1 = {
  internal: InternalBffContractV1,
  s2Bff: S2BffV1,
  s8Auth: S8AuthV1,
};
