export interface SagaRecord {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly status: "running" | "completed" | "compensated" | "failed";
  readonly failStep3: boolean;
  readonly delayMs: number;
  readonly stepsCompleted: readonly string[];
  readonly compensatedSteps: readonly string[];
  readonly attempts: number;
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

export interface DomainPersistence {
  createOrGetInitial(input: {
    chirpId: string;
    failStep3: boolean;
    delayMs: number;
  }): Promise<{ readonly record: SagaRecord; readonly created: boolean }>;
  getSaga(sagaId: string): Promise<SagaRecord | null>;
  listIncomplete(): Promise<SagaRecord[]>;
  incrementAttempt(sagaId: string): Promise<SagaRecord | null>;
  markStep1ReserveQuota(
    sagaId: string,
    chirpId: string,
  ): Promise<SagaRecord | null>;
  markStep2PersistChirp(
    sagaId: string,
    chirpId: string,
  ): Promise<SagaRecord | null>;
  markStep3Complete(
    sagaId: string,
    chirpId: string,
  ): Promise<SagaRecord | null>;
  markCompensated(
    sagaId: string,
    chirpId: string,
  ): Promise<SagaRecord | null>;
  stats(): Promise<SagaStatsSnapshot>;
  close(): Promise<void>;
}
