export type TransportBackendKind =
  | 'inproc'
  | 'pg-listen-notify'
  | 'redis-streams'
  | 'garnet-lua'
  | 'rabbitmq-classic';

export type AppRole = 'all' | 'worker';

export type ChirpStepName =
  | 'reserve_quota'
  | 'persist_chirp'
  | 'notify_audit'
  | 'release_chirp'
  | 'release_quota';

export type ChirpMessageType =
  | 'SagaStarted'
  | 'QuotaReserved'
  | 'ChirpPersisted'
  | 'AuditNotified'
  | 'AuditFailed';

export interface SagaRecord {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly status: 'running' | 'completed' | 'compensated' | 'failed';
  readonly failStep3: boolean;
  readonly delayMs: number;
  readonly stepsCompleted: readonly string[];
  readonly compensatedSteps: readonly string[];
  readonly attempts: number;
  readonly workerReplicasSeen?: readonly string[];
}

export interface SagaStatsSnapshot {
  readonly completedSagas: number;
  readonly compensatedSagas: number;
  readonly runningSagas: number;
  readonly reservedQuota: number;
  readonly activeChirps: number;
  readonly auditRecords: number;
  readonly leakedQuota: number;
}

export interface OutboxStatsSnapshot {
  readonly pendingCount: number;
  readonly dispatchedCount: number;
  readonly deadLetteredCount: number;
  readonly recoveredCount: number;
  readonly totalRows: number;
}

export interface WorkerStatsSnapshot {
  readonly replicaId: string;
  readonly role: AppRole;
  readonly backend: TransportBackendKind;
  readonly pid: number;
  readonly startedAt: string;
  readonly ackedCount: number;
  readonly reclaimedCount: number;
  readonly redeliveredCount: number;
  readonly deadLetteredCount: number;
  readonly duplicateSuppressedCount: number;
  readonly inflightCount: number;
  readonly inflightSagas?: readonly string[];
  readonly inflightStep2Sagas?: readonly string[];
  readonly byStep: Readonly<Record<string, number>>;
  readonly queueDepth?: number;
  readonly delayedDepth?: number;
  readonly dlqDepth?: number;
  readonly fallbackUsed?: boolean;
  readonly fallbackReason?: string;
}

export interface ChirpWorkflowMessage {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly step: 'step1_reserve_quota' | 'step2_persist_chirp' | 'step3_notify_audit';
  readonly failStep3: boolean;
  readonly delayMs: number;
  readonly outboxId?: string;
  readonly originReplica?: string;
}
