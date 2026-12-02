/**
 * Engine-isolated Bundle-First -> `deno compile` AOT builder for Wave F1 S9 ORM.
 *
 * Writes the temporary `nodeModulesDir: "none"` compile config outside the
 * workspace directory so `deno bundle` / `deno compile` inherit exact merged
 * imports without traversing sibling workspace members (`apps/netscript-web`).
 */

import { parseArgs } from '@std/cli/parse-args';
import { dirname, fromFileUrl, join, resolve } from '@std/path';

const SCRIPT_DIR = dirname(fromFileUrl(import.meta.url));
const SERVICE_ROOT = dirname(SCRIPT_DIR);
const PROJECT_ROOT = dirname(dirname(SERVICE_ROOT));
const DEFAULT_V8_FLAGS = ['--max-old-space-size=1024'] as const;

const EXTERNAL_IMPORTS: Record<string, string> = {
  'tslib': 'npm:tslib@^2.8.1',
  'web-streams-polyfill': 'npm:web-streams-polyfill@^4.0.0',
  'rdf-canonize-native': 'npm:rdf-canonize-native@^2.0.0',
  'mysql2': 'npm:mysql2@^3.24.6',
  'mysql2/promise': 'npm:mysql2@^3.24.6/promise',
};

const BUNDLE_EXTERNAL_PACKAGES = Object.keys(EXTERNAL_IMPORTS);

function rewriteRelativeImports(
  imports: Record<string, string>,
  baseDir: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(imports)) {
    if (v.startsWith('./') || v.startsWith('../')) {
      out[k] = resolve(baseDir, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function buildTempCompileConfig(): Promise<string> {
  const rootCfg = JSON.parse(await Deno.readTextFile(join(PROJECT_ROOT, 'deno.json'))) as {
    imports?: Record<string, string>;
    minimumDependencyAge?: unknown;
    unstable?: string[];
    compilerOptions?: unknown;
  };
  const svcCfg = JSON.parse(await Deno.readTextFile(join(SERVICE_ROOT, 'deno.json'))) as {
    imports?: Record<string, string>;
  };

  const mergedImports: Record<string, string> = {
    ...rewriteRelativeImports(rootCfg.imports ?? {}, PROJECT_ROOT),
    ...rewriteRelativeImports(svcCfg.imports ?? {}, SERVICE_ROOT),
    ...EXTERNAL_IMPORTS,
  };
  delete mergedImports['prisma'];

  return JSON.stringify(
    {
      name: '@netscript-wave1/s9-bundle',
      version: '1.0.0',
      nodeModulesDir: 'none',
      minimumDependencyAge: rootCfg.minimumDependencyAge,
      unstable: rootCfg.unstable ?? ['kv', 'raw-imports', 'sloppy-imports'],
      imports: mergedImports,
      compilerOptions: rootCfg.compilerOptions ?? { strict: true },
    },
    null,
    2,
  );
}

function patchBundleJs(
  source: string,
): { readonly code: string; readonly shimPatched: boolean; readonly importsRewritten: number } {
  let content = source;
  let shimPatched = false;

  const shimRegex =
    /var\s+(\w+)\s*=\s*\(\w+=>\s*typeof\s+require\s*<\s*"u"\s*\?\s*require\s*:\s*typeof\s+Proxy\s*<\s*"u"[\s\S]*?is not supported'\)\s*\}\s*\)\s*;/;
  const shimMatch = content.match(shimRegex);
  if (shimMatch) {
    const varName = shimMatch[1];
    const fullShim = shimMatch[0];
    const replacement =
      `import{createRequire as __cr}from"node:module";var ${varName}=__cr(import.meta.url);`;
    const idx = content.indexOf(fullShim);
    content = content.substring(0, idx) + replacement + content.substring(idx + fullShim.length);
    shimPatched = true;
  }

  let importsRewritten = 0;
  const entries = Object.entries(EXTERNAL_IMPORTS).sort((a, b) => b[0].length - a[0].length);
  for (const [pkg, npmSpecifier] of entries) {
    const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const bareImport = new RegExp(
      `((?:import\\s*[^(][^;]*?from\\s*|import\\s*\\())(["'])${escaped}\\2`,
      'g',
    );
    content = content.replace(bareImport, (_m, prefix: string, quote: string) => {
      importsRewritten++;
      return `${prefix}${quote}${npmSpecifier}${quote}`;
    });
  }

  return { code: content, shimPatched, importsRewritten };
}

async function runDeno(cwd: string, args: readonly string[], label: string): Promise<void> {
  const proc = new Deno.Command(Deno.execPath(), {
    cwd,
    args: [...args],
    stdin: 'null',
    stdout: 'inherit',
    stderr: 'piped',
  });
  const out = await proc.output();
  const stderr = new TextDecoder().decode(out.stderr).trim();
  if (!out.success) {
    throw new Error(`${label} failed (exit ${out.code}):\n${stderr}`);
  }
  if (stderr) console.error(stderr);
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
  const externalFlags = BUNDLE_EXTERNAL_PACKAGES.flatMap((pkg) => ['--external', pkg]);

  try {
    await runDeno(
      SERVICE_ROOT,
      [
        'bundle',
        `--config=${compileConfigPath}`,
        '--no-lock',
        '--platform=deno',
        '--quiet',
        '--unstable-raw-imports',
        '--minify',
        ...externalFlags,
        `--output=${bundlePath}`,
        opts.entry,
      ],
      `deno bundle (${opts.engine})`,
    );

    const rawBundle = await Deno.readTextFile(bundlePath);
    const patched = patchBundleJs(rawBundle);
    if (patched.shimPatched || patched.importsRewritten > 0) {
      await Deno.writeTextFile(bundlePath, patched.code);
    }

    await runDeno(
      SERVICE_ROOT,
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

    const binaryBytes = (await Deno.stat(opts.outPath)).size;
    console.log(
      JSON.stringify({
        engine: opts.engine,
        outPath: opts.outPath,
        binarySizeBytes: binaryBytes,
        shimPatched: patched.shimPatched,
        importsRewritten: patched.importsRewritten,
      }),
    );
  } finally {
    await Deno.remove(compileConfigPath).catch(() => {});
    await Deno.remove(bundlePath).catch(() => {});
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ['out-dir'],
    default: { 'out-dir': 'dist' },
  });
  const outDir = resolve(SERVICE_ROOT, String(args['out-dir']));
  const tmpDir = await Deno.makeTempDir({ prefix: 'wave1-s9-build-' });
  try {
    await buildEntry({
      engine: 'postgres',
      entry: 'src/entry-pg.ts',
      outPath: join(outDir, 'wave1-s9-pg'),
      tmpDir,
    });
    await buildEntry({
      engine: 'mysql',
      entry: 'src/entry-mysql.ts',
      outPath: join(outDir, 'wave1-s9-mysql'),
      tmpDir,
    });
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}
