import { parentPort } from "node:worker_threads";
import { runCpuKernel } from "./cpu-kernel";

if (!parentPort) {
  throw new Error("cpu-worker must be launched inside worker_threads");
}

interface WorkerRequest {
  id: number;
  type: "cpu" | "io";
  iterations?: number;
  delayMs?: number;
}

parentPort.on("message", (msg: WorkerRequest) => {
  const t0 = performance.now();
  if (msg.type === "cpu") {
    const iterations = msg.iterations ?? 2_000_000;
    const digest = runCpuKernel(iterations);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    parentPort!.postMessage({ id: msg.id, digest, durationMs });
    return;
  }

  const delayMs = msg.delayMs ?? 10;
  setTimeout(() => {
    const durationMs = Number((performance.now() - t0).toFixed(2));
    parentPort!.postMessage({ id: msg.id, durationMs });
  }, delayMs);
});
