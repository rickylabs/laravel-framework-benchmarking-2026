import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireFromCwd = createRequire(path.join(process.cwd(), "package.json"));
const { bundleWorkflowCode } = requireFromCwd("@temporalio/worker");

const workflowFile = path.resolve(process.argv[2] || "s3/temporal/workflows.ts");
const outDir = path.resolve(process.argv[3] || "dist");
fs.mkdirSync(outDir, { recursive: true });

const { code } = await bundleWorkflowCode({
  workflowsPath: workflowFile,
});

const outPath = path.join(outDir, "workflow-bundle.js");
fs.writeFileSync(outPath, code, "utf8");
console.log(`Bundled Temporal workflows -> ${outPath} (${code.length} bytes)`);
