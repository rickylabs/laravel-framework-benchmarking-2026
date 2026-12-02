// Query client for the 's2-bff' service. `netscript ui add` (data-bound pages and
// islands) and `netscript generate resource` select this module by its `…Name` and
// `…Queries = createQueryFactories(` exports. It can have no importers until a data-bound
// screen exists; keep it, because deleting it disables those generators.

import { createServiceClient } from '@netscript/sdk/client';
import { createQueryFactories } from '@netscript/sdk/query';
import { S2BffContractV1 } from '@wave2-chirper/contracts';

export const s2BffName = 's2-bff';
export const s2BffRouterName = 's2Bff';
export const s2BffContract = S2BffContractV1;

export const s2BffClient = createServiceClient<typeof s2BffContract>({
  contract: s2BffContract,
  serviceName: s2BffName,
  routerName: s2BffRouterName,
});

export const s2BffQueries = createQueryFactories({
  s2Bff: {
    contract: s2BffContract,
    client: s2BffClient,
  },
}).s2Bff;

export const s2BffListInvalidation = { queryKey: s2BffQueries.list.clientKey() } as const;
