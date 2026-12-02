import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "./activities.js";

const { reserveDraft, cancelDraft, recordWorkflowState } = proxyActivities<typeof activities>({
  startToCloseTimeout: "10 seconds",
  retry: { maximumAttempts: 3 },
});

const { publishIndex, notifyAudit } = proxyActivities<typeof activities>({
  startToCloseTimeout: "10 seconds",
  retry: { maximumAttempts: 1 },
});

export interface PublishWorkflowInput {
  runId: string;
  text: string;
  authorId: number;
  failAtStep?: "index" | "notify";
  traceId: string;
  traceparent?: string;
}

export interface PublishWorkflowResult {
  id: string;
  state: "completed" | "compensated";
  steps: string[];
  chirp_id: number | null;
}

export async function publishChirpWorkflow(
  input: PublishWorkflowInput,
): Promise<PublishWorkflowResult> {
  const steps: string[] = [];
  let chirpId: number | null = null;

  try {
    chirpId = await reserveDraft({
      text: input.text,
      authorId: input.authorId,
    });
    steps.push("reserve_draft");

    await publishIndex({
      chirpId,
      failAtStep: input.failAtStep,
    });
    steps.push("publish_index");

    await notifyAudit({
      chirpId,
      failAtStep: input.failAtStep,
      traceId: input.traceId,
      traceparent: input.traceparent,
    });
    steps.push("notify_audit");

    await recordWorkflowState({
      runId: input.runId,
      state: "completed",
      chirpId,
      steps,
      error: null,
    });

    return {
      id: input.runId,
      state: "completed",
      steps,
      chirp_id: chirpId,
    };
  } catch (err) {
    if (chirpId !== null) {
      await cancelDraft({ chirpId });
      steps.push("cancel_draft");
    }
    const errMessage = err instanceof Error ? err.message : String(err);
    await recordWorkflowState({
      runId: input.runId,
      state: "compensated",
      chirpId: null,
      steps,
      error: errMessage,
    });

    return {
      id: input.runId,
      state: "compensated",
      steps,
      chirp_id: null,
    };
  }
}
