/**
 * Remove scaffold placeholders before real Prisma and Zod generation.
 *
 * @module
 */

const seededFiles = [
  new URL('../schema/.generated/client.server.ts', import.meta.url),
  new URL('../schema/.generated/zod/crud.ts', import.meta.url),
];

for (const file of seededFiles) {
  try {
    await Deno.remove(file);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }
}

try {
  await Deno.remove(new URL('../schema/.generated/zod', import.meta.url), { recursive: true });
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) {
    throw error;
  }
}
