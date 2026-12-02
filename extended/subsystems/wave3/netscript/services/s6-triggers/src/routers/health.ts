/**
 * Health check router — implements the S6Triggers service's
 * v1 health contract.
 */

import { v1 } from '@wave3-chirper/contracts';

const startTime = Date.now();

export const health = {
  check: v1.s6Triggers.health.check.handler(() => ({
    status: 'healthy' as const,
    service: 's6-triggers',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
  })),
};
