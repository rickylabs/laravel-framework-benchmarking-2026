/**
 * Health check router — implements the S2Bff service's
 * v1 health contract.
 */

import { v1 } from '@wave2-chirper/contracts';

const startTime = Date.now();

export const health = {
  check: v1.s2Bff.health.check.handler(() => ({
    status: 'healthy' as const,
    service: 's2-bff',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
  })),
};
