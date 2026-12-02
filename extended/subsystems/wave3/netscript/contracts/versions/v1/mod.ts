/**
 * @module contracts/versions/v1
 *
 * Version 1 contract definitions.
 */

import { EchoContractV1 } from './echo.contract.ts';
import { S10ValidationContractV1, S10ValidationV1 } from './s10-validation.contract.ts';
import { S3SagasContractV1, S3SagasV1 } from './s3-sagas.contract.ts';
import { S6TriggersContractV1, S6TriggersV1 } from './s6-triggers.contract.ts';

export { EchoContractV1, S10ValidationContractV1, S3SagasContractV1, S6TriggersContractV1 };
export {
  EchoAuthorSchema,
  EchoItemSchema,
  EchoValidateInputSchema,
  EchoValidateOutputSchema,
} from './echo.contract.ts';
export type * from './echo.contract.ts';
export type * from './s10-validation.contract.ts';
export type * from './s3-sagas.contract.ts';
export type * from './s6-triggers.contract.ts';

export const v1 = {
  echo: EchoContractV1,
  s10Validation: S10ValidationV1,
  s3Sagas: S3SagasV1,
  s6Triggers: S6TriggersV1,
};
