// Query client for the 'chirps' service. `netscript ui add` (data-bound pages and
// islands) and `netscript generate resource` select this module by its `…Name` and
// `…Queries = createQueryFactories(` exports. It can have no importers until a data-bound
// screen exists; keep it, because deleting it disables those generators.

import { createServiceClient } from '@netscript/sdk/client';
import { createQueryFactories } from '@netscript/sdk/query';
import { ChirpsContractV1 } from '@netscript-deno/contracts';

export const chirpsName = 'chirps';
export const chirpsRouterName = 'chirps';
export const chirpsContract = ChirpsContractV1;

export const chirpsClient = createServiceClient<typeof chirpsContract>({
  contract: chirpsContract,
  serviceName: chirpsName,
  routerName: chirpsRouterName,
});

export const chirpsQueries = createQueryFactories({
  chirps: {
    contract: chirpsContract,
    client: chirpsClient,
  },
}).chirps;

export const chirpsListInvalidation = { queryKey: chirpsQueries.list.clientKey() } as const;
