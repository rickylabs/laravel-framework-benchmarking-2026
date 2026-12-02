/**
 * Health check router — implements the S7Streams service's
 * v1 health contract.
 */

import { v1 } from '@wave1-chirper/contracts';

const startTime = Date.now();

export const health = {
  check: v1.s7Streams.health.check.handler(() => ({
    status: 'healthy' as const,
    service: 's7-streams',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptime: Math.floor((Date.now() - startTime) / 1000),
  })),
};
