/**
 * Two-stage Bundle-First -> `deno compile` AOT builder for NetScript Enterprise Chirper.
 *
 * Stage 1 (`deno bundle`):
 *   - Uses a temporary `nodeModulesDir: "none"` config inheriting exact `"imports"`
 *     from `deno.json` so `@prisma/client` PostgreSQL WASM (base64-inlined by
 *     `runtime = "deno"`), `@prisma/adapter-pg`, `pg`, `@orpc/*`, `zod`, `hono`,
 *     and all `@netscript/*` packages are bundled & minified into one JS file while
 *     unused database engines are tree-shaken away.
 *   - Externalizes `tslib`, `web-streams-polyfill`, `rdf-canonize-native`, and `ioredis`,
 *     fixing esbuild's CJS `createRequire` shim and bare external specifiers.
 *
 * Stage 2 (`deno compile`):
 *   - Compiles the patched bundle with `--v8-flags=--max-old-space-size=1024`
 *     (keeping TurboFan/Sparkplug JIT active for API throughput) and
 *     `--exclude-unused-npm` into a standalone executable (`dist/chirper`).
 *
 * Usage:
 *   deno run -A scripts/build-compiled.ts --out /out/chirper
 *
 * @module
 */

import { parseArgs } from '@std/cli/parse-args';
import { dirname, fromFileUrl, join, resolve } from '@std/path';

const SCRIPT_DIR = dirname(fromFileUrl(import.meta.url));
const PROJECT_ROOT = dirname(SCRIPT_DIR);

const DEFAULT_V8_FLAGS = ['--max-old-space-size=1024'] as const;

const EXTERNAL_IMPORTS: Record<string, string> = {
  'tslib': 'npm:tslib@^2.8.1',
  'web-streams-polyfill': 'npm:web-streams-polyfill@^4.0.0',
  'rdf-canonize-native': 'npm:rdf-canonize-native@^2.0.0',
  'ioredis': 'npm:ioredis@^5.11.1',
};

const BUNDLE_EXTERNAL_PACKAGES = Object.keys(EXTERNAL_IMPORTS);

async function buildTempCompileConfig(projectRoot: string): Promise<string> {
  const baseText = await Deno.readTextFile(join(projectRoot, 'deno.json'));
  const baseCfg = JSON.parse(baseText) as {
    imports?: Record<string, string>;
    minimumDependencyAge?: unknown;
    unstable?: string[];
    compilerOptions?: unknown;
  };
  const filteredImports: Record<string, string> = {
    ...(baseCfg.imports ?? {}),
    ...EXTERNAL_IMPORTS,
  };
  // `prisma` CLI is only needed for codegen, never inside the compiled runtime binary.
  delete filteredImports['prisma'];

  return JSON.stringify(
    {
      name: '@netscript-enterprise/chirper-bundle',
      version: '2.0.0',
      nodeModulesDir: 'none',
      minimumDependencyAge: baseCfg.minimumDependencyAge,
      unstable: baseCfg.unstable ?? ['kv', 'raw-imports', 'sloppy-imports'],
      imports: filteredImports,
      compilerOptions: baseCfg.compilerOptions ?? { strict: true },
    },
    null,
    2,
  );
}

/** Apply CJS `createRequire` shim fix and rewrite bare external imports to `npm:`. */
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

async function runDeno(
  cwd: string,
  args: readonly string[],
  label: string,
): Promise<void> {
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
  if (stderr) {
    console.error(stderr);
  }
}

export async function buildCompiledBinary(opts: {
  readonly projectRoot: string;
  readonly outPath: string;
  readonly target?: string;
  readonly keepBundle?: boolean;
}): Promise<void> {
  const compileConfigName = '.compile-enterprise.json';
  const compileConfigPath = join(opts.projectRoot, compileConfigName);
  const bundleName = '.bundle-enterprise.js';
  const bundlePath = join(opts.projectRoot, bundleName);

  await Deno.mkdir(dirname(opts.outPath), { recursive: true });
  await Deno.writeTextFile(compileConfigPath, await buildTempCompileConfig(opts.projectRoot));

  const externalFlags = BUNDLE_EXTERNAL_PACKAGES.flatMap((pkg) => ['--external', pkg]);

  try {
    const t0 = performance.now();
    await runDeno(
      opts.projectRoot,
      [
        'bundle',
        `--config=${compileConfigName}`,
        '--no-lock',
        '--platform=deno',
        '--quiet',
        '--unstable-raw-imports',
        '--minify',
        ...externalFlags,
        `--output=${bundlePath}`,
        'src/cli.ts',
      ],
      'deno bundle',
    );
    const bundleMs = performance.now() - t0;

    const rawBundle = await Deno.readTextFile(bundlePath);
    const patched = patchBundleJs(rawBundle);
    if (patched.shimPatched || patched.importsRewritten > 0) {
      await Deno.writeTextFile(bundlePath, patched.code);
    }

    const bundleBytes = (await Deno.stat(bundlePath)).size;
    const engines = ['mysql', 'postgresql', 'sqlite', 'cockroachdb', 'sqlserver']
      .filter((e) => patched.code.includes(`"activeProvider":"${e}"`));

    const t1 = performance.now();
    await runDeno(
      opts.projectRoot,
      [
        'compile',
        `--config=${compileConfigName}`,
        '--no-lock',
        '--no-check',
        '--quiet',
        '--unstable-raw-imports',
        '--unstable-kv',
        '--unstable-no-legacy-abort',
        '--exclude-unused-npm',
        `--v8-flags=${DEFAULT_V8_FLAGS.join(',')}`,
        '-A',
        ...(opts.target ? [`--target=${opts.target}`] : []),
        `--output=${opts.outPath}`,
        bundleName,
      ],
      'deno compile',
    );
    const compileMs = performance.now() - t1;
    const binaryBytes = (await Deno.stat(opts.outPath)).size;

    console.log(
      JSON.stringify(
        {
          outPath: opts.outPath,
          bundleSizeBytes: bundleBytes,
          binarySizeBytes: binaryBytes,
          bundleDurationMs: Number(bundleMs.toFixed(1)),
          compileDurationMs: Number(compileMs.toFixed(1)),
          shimPatched: patched.shimPatched,
          importsRewritten: patched.importsRewritten,
          wasmEnginesDetected: engines,
        },
        null,
        2,
      ),
    );
  } finally {
    await Deno.remove(compileConfigPath).catch(() => {});
    if (!opts.keepBundle) {
      await Deno.remove(bundlePath).catch(() => {});
    }
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ['out', 'target'],
    boolean: ['keep-bundle'],
    default: {
      out: 'dist/chirper',
      'keep-bundle': false,
    },
  });
  await buildCompiledBinary({
    projectRoot: PROJECT_ROOT,
    outPath: resolve(PROJECT_ROOT, String(args.out)),
    target: typeof args.target === 'string' && args.target.length > 0 ? args.target : undefined,
    keepBundle: Boolean(args['keep-bundle']),
  });
}
