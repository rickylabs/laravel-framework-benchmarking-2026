/**
 * NetScript S3 Chirp Publish Durable Saga Definition (`@netscript/plugin-sagas-core`).
 *
 * Implements the 3-step compensating workflow (`reserve_quota` -> `persist_chirp` -> `notify_audit`)
 * with reverse compensation (`release_chirp`, `release_quota`) via `sagaCompensate`
 * and zero `@saga-bus/*` runtime dependencies.
 */

import {
  defineSaga,
  sagaCompensate,
  sagaComplete,
  type SagaCorrelationKey,
} from '@netscript/plugin-sagas-core';

export type ChirpPublishSagaState = Readonly<{
  sagaId: string;
  chirpId: string;
  status: 'running' | 'completed' | 'compensated' | 'failed';
  failStep3: boolean;
  stepsCompleted: readonly string[];
  compensatedSteps: readonly string[];
  attempts: number;
}>;

export interface ChirpSagaStepPayload {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly failStep3?: boolean;
  readonly attempts?: number;
}

export const chirpPublishSaga = defineSaga('chirp-publish-saga')
  .durability('t1')
  .state<ChirpPublishSagaState>({
    sagaId: '',
    chirpId: '',
    status: 'running',
    failStep3: false,
    stepsCompleted: [],
    compensatedSteps: [],
    attempts: 1,
  })
  .correlate((msg: Readonly<{ payload: unknown }>) => {
    const payload = msg.payload as { sagaId?: string } | undefined;
    return (payload?.sagaId ?? '') as SagaCorrelationKey;
  })
  .on<'SagaStarted', ChirpSagaStepPayload>('SagaStarted', (ctx, event) => {
    ctx.state = {
      ...ctx.state,
      sagaId: event.payload.sagaId,
      chirpId: event.payload.chirpId,
      failStep3: Boolean(event.payload.failStep3),
      attempts: event.payload.attempts ?? ctx.state.attempts,
      status: 'running',
    };
    return [];
  })
  .on<'QuotaReserved', ChirpSagaStepPayload>('QuotaReserved', (ctx, event) => {
    const steps = ctx.state.stepsCompleted.includes('reserve_quota')
      ? ctx.state.stepsCompleted
      : [...ctx.state.stepsCompleted, 'reserve_quota'];
    ctx.state = {
      ...ctx.state,
      sagaId: ctx.state.sagaId || event.payload.sagaId,
      chirpId: ctx.state.chirpId || event.payload.chirpId,
      stepsCompleted: steps,
    };
    return [];
  })
  .on<'ChirpPersisted', ChirpSagaStepPayload>('ChirpPersisted', (ctx) => {
    const steps = ctx.state.stepsCompleted.includes('persist_chirp')
      ? ctx.state.stepsCompleted
      : [...ctx.state.stepsCompleted, 'persist_chirp'];
    ctx.state = {
      ...ctx.state,
      stepsCompleted: steps,
    };
    return [];
  })
  .on<'AuditNotified', ChirpSagaStepPayload>('AuditNotified', (ctx) => {
    const steps = ctx.state.stepsCompleted.includes('notify_audit')
      ? ctx.state.stepsCompleted
      : [...ctx.state.stepsCompleted, 'notify_audit'];
    ctx.state = {
      ...ctx.state,
      status: 'completed',
      stepsCompleted: steps,
    };
    return [sagaComplete({ sagaId: ctx.state.sagaId, chirpId: ctx.state.chirpId })];
  })
  .on<'AuditFailed', ChirpSagaStepPayload>('AuditFailed', (_ctx, event) => {
    return [sagaCompensate({ type: 'AuditFailed', payload: event.payload }, 'failStep3')];
  })
  .compensate<'AuditFailed', ChirpSagaStepPayload>('AuditFailed', (ctx) => {
    ctx.state = {
      ...ctx.state,
      status: 'compensated',
      compensatedSteps: ['release_chirp', 'release_quota'],
    };
    return [];
  })
  .build();
