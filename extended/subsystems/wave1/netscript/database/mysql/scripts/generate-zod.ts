/**
 * Thin wrapper around @netscript/database Zod generation.
 *
 * @module
 */

import { generateZodSchemas, runWriteCrudZodBarrel } from '@netscript/database/scripts';

const ZOD_OUTPUT_DIR = new URL('../schema/.generated/zod', import.meta.url).pathname
  .replace(/^\/([A-Z]:)/, '$1');
const CRUD_MODEL_NAME = 'ExampleRecord';

if (import.meta.main) {
  const code = await generateZodSchemas({ zodOutputDir: ZOD_OUTPUT_DIR });
  if (code === 0) {
    await runWriteCrudZodBarrel(ZOD_OUTPUT_DIR, CRUD_MODEL_NAME);
  }
  Deno.exit(code);
}
