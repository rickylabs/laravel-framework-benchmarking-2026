/**
 * Bundle-First -> `deno compile` AOT builder for the MikroORM v7 Spike.
 *
 * Isolates `compileConfig.json` in a temp directory (`nodeModulesDir: "none"`)
 * so `deno compile --exclude-unused-npm` completes cleanly in seconds with zero
 * CJS require-shim patching or Prisma WASM embedding.
 */

import { parseArgs } from '@std/cli/parse-args';
import { dirname, fromFileUrl, join, resolve } from '@std/path';

const SCRIPT_DIR = dirname(fromFileUrl(import.meta.url));
const PROJECT_ROOT = dirname(SCRIPT_DIR);
const DEFAULT_V8_FLAGS = ['--max-old-space-size=1024'] as const;

async function buildTempCompileConfig(): Promise<string> {
  const cfg = JSON.parse(await Deno.readTextFile(join(PROJECT_ROOT, 'deno.json'))) as {
    imports?: Record<string, string>;
    unstable?: string[];
    compilerOptions?: unknown;
  };
  return JSON.stringify(
    {
      name: '@spike/mikroorm-bundle',
      version: '0.1.0',
      nodeModulesDir: 'none',
      unstable: cfg.unstable ?? ['kv', 'raw-imports', 'sloppy-imports'],
      imports: cfg.imports ?? {},
      compilerOptions: cfg.compilerOptions ?? { strict: true, isolatedDeclarations: true },
    },
    null,
    2,
  );
}

async function runDeno(cwd: string, args: readonly string[], label: string): Promise<number> {
  const t0 = performance.now();
  const proc = new Deno.Command(Deno.execPath(), {
    cwd,
    args: [...args],
    stdin: 'null',
    stdout: 'inherit',
    stderr: 'piped',
  });
  const out = await proc.output();
  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  const stderr = new TextDecoder().decode(out.stderr).trim();
  if (!out.success) {
    throw new Error(`${label} failed (exit ${out.code}):\n${stderr}`);
  }
  if (stderr) console.error(stderr);
  return elapsedMs;
}

async function buildEntry(opts: {
  readonly engine: 'postgres' | 'mysql';
  readonly entry: string;
  readonly outPath: string;
  readonly tmpDir: string;
}): Promise<void> {
  const compileConfigPath = join(opts.tmpDir, `compile-${opts.engine}.json`);
  const bundlePath = join(opts.tmpDir, `bundle-${opts.engine}.js`);

  await Deno.mkdir(dirname(opts.outPath), { recursive: true });
  await Deno.writeTextFile(compileConfigPath, await buildTempCompileConfig());

  try {
    const bundleMs = await runDeno(
      PROJECT_ROOT,
      [
        'bundle',
        `--config=${compileConfigPath}`,
        '--no-lock',
        '--platform=deno',
        '--quiet',
        '--unstable-raw-imports',
        '--minify',
        `--output=${bundlePath}`,
        opts.entry,
      ],
      `deno bundle (${opts.engine})`,
    );
    const bundleSizeBytes = (await Deno.stat(bundlePath)).size;

    const compileMs = await runDeno(
      PROJECT_ROOT,
      [
        'compile',
        `--config=${compileConfigPath}`,
        '--no-lock',
        '--no-check',
        '--quiet',
        '--unstable-raw-imports',
        '--unstable-kv',
        '--unstable-no-legacy-abort',
        '--exclude-unused-npm',
        `--v8-flags=${DEFAULT_V8_FLAGS.join(',')}`,
        '-A',
        `--output=${opts.outPath}`,
        bundlePath,
      ],
      `deno compile (${opts.engine})`,
    );

    const binarySizeBytes = (await Deno.stat(opts.outPath)).size;
    console.log(
      JSON.stringify({
        engine: opts.engine,
        outPath: opts.outPath,
        bundleSizeBytes,
        binarySizeBytes,
        bundleMs,
        compileMs,
      }),
    );
  } finally {
    await Deno.remove(compileConfigPath).catch(() => {});
    await Deno.remove(bundlePath).catch(() => {});
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ['out-dir', 'engine'],
    default: { 'out-dir': 'dist', engine: 'all' },
  });
  const outDir = resolve(PROJECT_ROOT, String(args['out-dir']));
  const engine = String(args.engine);
  const tmpDir = await Deno.makeTempDir({ prefix: 'spike-mikroorm-build-' });
  try {
    if (engine === 'all' || engine === 'postgres') {
      await buildEntry({
        engine: 'postgres',
        entry: 'src/entry-pg.ts',
        outPath: join(outDir, 'spike-mikroorm-pg'),
        tmpDir,
      });
    }
    if (engine === 'all' || engine === 'mysql') {
      await buildEntry({
        engine: 'mysql',
        entry: 'src/entry-mysql.ts',
        outPath: join(outDir, 'spike-mikroorm-mysql'),
        tmpDir,
      });
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}
