import fs from "node:fs";
import path from "node:path";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import * as activities from "./activities.js";
import { publishSagaWorkflow, type Wave3SagaResult } from "./workflows.js";

const TASK_QUEUE = "wave3-sagas";

function getTemporalAddress(): string {
  return process.env.TEMPORAL_ADDRESS?.trim() || "temporal:7233";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
      for (let attempt = 1; attempt <= 25; attempt++) {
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

export async function startSagaAsync(params: {
  sagaId: string;
  chirpId: string;
  failStep3: boolean;
  delayMs: number;
}): Promise<void> {
  const client = await getTemporalClient();
  await client.workflow.start(publishSagaWorkflow, {
    taskQueue: TASK_QUEUE,
    workflowId: params.sagaId,
    args: [params],
    workflowTaskTimeout: "2 seconds",
    workflowExecutionTimeout: "30 seconds",
  });
}

export async function executeSagaSync(params: {
  sagaId: string;
  chirpId: string;
  failStep3: boolean;
  delayMs: number;
}): Promise<Wave3SagaResult> {
  const client = await getTemporalClient();
  return await client.workflow.execute(publishSagaWorkflow, {
    taskQueue: TASK_QUEUE,
    workflowId: params.sagaId,
    args: [params],
    workflowTaskTimeout: "2 seconds",
    workflowExecutionTimeout: "30 seconds",
  });
}

export function startTemporalWorker(): void {
  if (workerInstance || workerStopRequested) return;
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
          maxConcurrentActivityTaskExecutions: 32,
          maxConcurrentWorkflowTaskExecutions: 32,
          stickyQueueScheduleToStartTimeout: "1s",
          ...(usePrebuilt
            ? { workflowBundle: { codePath: bundlePath } }
            : {
                workflowsPath: path.resolve(
                  process.cwd(),
                  "s3/temporal/workflows.ts",
                ),
              }),
        });
        await workerInstance.run();
        break;
      } catch {
        if (workerStopRequested) break;
        workerInstance = null;
        if (nativeConn) {
          await nativeConn.close().catch(() => {});
          nativeConn = null;
        }
        await sleep(500);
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
      // ignore
    }
    workerInstance = null;
  }
  if (nativeConn) {
    await nativeConn.close().catch(() => {});
    nativeConn = null;
  }
}
