/**
 * @module contracts/versions/v1
 *
 * Version 1 contract definitions.
 */

import { ChirpsContractV1, ChirpsV1 } from './chirps.contract.ts';

export { ChirpsContractV1, ChirpsV1 };
export * from './chirps.contract.ts';

export const v1: { readonly chirps: typeof ChirpsV1 } = {
  chirps: ChirpsV1,
};
