/**
 * Patches generated Prisma 7 client entrypoint for Deno bundler compatibility,
 * mirroring `netscript-deno/database/postgres/scripts/patch-prisma-client.ts`.
 */
const generatedDir = new URL('../prisma/.generated', import.meta.url).pathname;

await Deno.copyFile(`${generatedDir}/client.ts`, `${generatedDir}/client.server.ts`);
await Deno.writeTextFile(
  `${generatedDir}/client.ts`,
  `export * from './browser.ts';\n`,
);
console.log(`Patched Prisma client in ${generatedDir}`);
