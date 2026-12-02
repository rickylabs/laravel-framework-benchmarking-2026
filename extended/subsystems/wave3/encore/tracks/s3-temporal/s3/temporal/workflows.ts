import { proxyActivities, sleep } from "@temporalio/workflow";
import type * as activities from "./activities.js";

const { reserveQuota, persistChirp, compensateSaga } = proxyActivities<
  typeof activities
>({
  startToCloseTimeout: "10 seconds",
  retry: { maximumAttempts: 3 },
});

const { notifyAudit } = proxyActivities<typeof activities>({
  startToCloseTimeout: "10 seconds",
  retry: { maximumAttempts: 1 },
});

export interface Wave3SagaInput {
  sagaId: string;
  chirpId: string;
  failStep3: boolean;
  delayMs: number;
}

export interface Wave3SagaResult {
  sagaId: string;
  chirpId: string;
  status: "completed" | "compensated";
}

export async function publishSagaWorkflow(
  input: Wave3SagaInput,
): Promise<Wave3SagaResult> {
  try {
    await reserveQuota({ sagaId: input.sagaId, chirpId: input.chirpId });
    if (input.delayMs > 0) {
      await sleep(input.delayMs);
    }
    await persistChirp({ sagaId: input.sagaId, chirpId: input.chirpId });
    await notifyAudit({
      sagaId: input.sagaId,
      chirpId: input.chirpId,
      failStep3: input.failStep3,
    });
    return {
      sagaId: input.sagaId,
      chirpId: input.chirpId,
      status: "completed",
    };
  } catch {
    await compensateSaga({ sagaId: input.sagaId, chirpId: input.chirpId });
    return {
      sagaId: input.sagaId,
      chirpId: input.chirpId,
      status: "compensated",
    };
  }
}
