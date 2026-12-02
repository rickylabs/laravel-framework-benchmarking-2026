import fs from "node:fs";
import path from "node:path";
import { bundleWorkflowCode } from "@temporalio/worker";

const outDir = path.resolve(process.argv[2] || "dist");
fs.mkdirSync(outDir, { recursive: true });

const { code } = await bundleWorkflowCode({
  workflowsPath: path.resolve("chirps/temporal/workflows.ts"),
});

const outPath = path.join(outDir, "workflow-bundle.js");
fs.writeFileSync(outPath, code, "utf8");
console.log(`Bundled Temporal workflows -> ${outPath} (${code.length} bytes)`);
