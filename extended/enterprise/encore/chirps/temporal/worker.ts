import fs from "node:fs";
import path from "node:path";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import * as activities from "./activities.js";
import { publishChirpWorkflow, type PublishWorkflowResult } from "./workflows.js";

const TASK_QUEUE = "chirper-workflows";

function getTemporalAddress(): string {
  return process.env.TEMPORAL_ADDRESS?.trim() || "temporal:7233";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let clientPromise: Promise<Client> | null = null;
let workerInstance: Worker | null = null;
let nativeConn: NativeConnection | null = null;
let workerStopRequested = false;

export async function getTemporalClient(): Promise<Client> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const address = getTemporalAddress();
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 20; attempt++) {
        try {
          const connection = await Connection.connect({ address });
          return new Client({ connection, namespace: "default" });
        } catch (err) {
          lastErr = err;
          await sleep(Math.min(1000, attempt * 150));
        }
      }
      clientPromise = null;
      throw lastErr;
    })();
  }
  return await clientPromise;
}

export async function runPublishSaga(params: {
  runId: string;
  text: string;
  authorId: number;
  failAtStep?: "index" | "notify";
  traceId: string;
  traceparent?: string;
}): Promise<PublishWorkflowResult> {
  await activities.recordWorkflowState({
    runId: params.runId,
    state: "running",
    chirpId: null,
    steps: [],
    error: null,
  });
  const client = await getTemporalClient();
  return await client.workflow.execute(publishChirpWorkflow, {
    taskQueue: TASK_QUEUE,
    workflowId: params.runId,
    args: [params],
    workflowExecutionTimeout: "15 seconds",
  });
}

export function startTemporalWorker(): void {
  if (workerInstance || workerStopRequested) {
    return;
  }

  void (async () => {
    const address = getTemporalAddress();
    const bundlePath = path.resolve(process.cwd(), "dist/workflow-bundle.js");
    const usePrebuilt = fs.existsSync(bundlePath);

    while (!workerStopRequested) {
      try {
        nativeConn = await NativeConnection.connect({ address });
        workerInstance = await Worker.create({
          connection: nativeConn,
          namespace: "default",
          taskQueue: TASK_QUEUE,
          activities,
          ...(usePrebuilt
            ? { workflowBundle: { codePath: bundlePath } }
            : { workflowsPath: path.resolve(process.cwd(), "chirps/temporal/workflows.ts") }),
        });
        await workerInstance.run();
        break;
      } catch {
        if (workerStopRequested) {
          break;
        }
        workerInstance = null;
        if (nativeConn) {
          await nativeConn.close().catch(() => {});
          nativeConn = null;
        }
        await sleep(150);
      }
    }
  })();
}

export async function stopTemporalWorker(): Promise<void> {
  workerStopRequested = true;
  if (workerInstance) {
    try {
      workerInstance.shutdown();
    } catch {
      // ignore if worker already shutting down
    }
    workerInstance = null;
  }
  if (nativeConn) {
    await nativeConn.close().catch(() => {});
    nativeConn = null;
  }
}
