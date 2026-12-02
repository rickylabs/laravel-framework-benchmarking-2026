/**
 * Health check router — implements the S5Workers service's
 * v1 health contract.
 */

import { v1 } from '@wave1-chirper/contracts';

const startTime = Date.now();

export const health = {
  check: v1.s5Workers.health.check.handler(() => ({
    status: 'healthy' as const,
    service: 's5-workers',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
  })),
};
