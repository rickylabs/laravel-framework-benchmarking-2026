/**
 * Two-stage Bundle-First -> `deno compile` AOT + V8 Flags builder for NetScript Chirper.
 *
 * Implements NetScript v0.0.10's production compilation pipeline
 * (`compile-bundler.ts` + `compile-runner.ts` + `v8-profiles.ts`):
 *   Stage 1: `deno bundle --platform=deno --unstable-raw-imports --minify --no-lock`
 *            using a temp `nodeModulesDir: "none"` config + minimal workspace
 *            (omitting `apps/*`, `aspire/*`, `plugins/*`, and inactive DB workspace)
 *            so `deno bundle` tree-shakes unused Prisma WASM engines and packages.
 *            Applies the `compile-bundler.ts` CJS `createRequire` shim fix and
 *            rewrites external bare specifiers to exact `npm:` specifiers.
 *   Stage 2: `deno compile --no-lock --no-check --unstable-raw-imports --unstable-kv
 *            --unstable-no-legacy-abort --exclude-unused-npm` with NetScript V8 flags
 *            into a standalone executable.
 *
 * Usage:
 *   deno run -A scripts/build-compiled.ts --provider mysql --v8-profile service-default --out dist/chirper
 *
 * @module
 */

import { parseArgs } from 'jsr:@std/cli@^1/parse-args';
import { dirname, join, resolve } from 'jsr:@std/path@^1';

export type ProviderKind = 'mysql' | 'postgres';
export type V8ProfileName = 'service-default' | 'api-throughput';

const V8_PROFILES: Record<V8ProfileName, readonly string[]> = {
  // NetScript CLI `v8-profiles.ts` service default (`type: 'service'`):
  // single-threaded, optimize-for-size, 256 MB cap, Sparkplug disabled for cold-start.
  'service-default': [
    '--single-threaded',
    '--optimize-for-size',
    '--max-old-space-size=256',
    '--no-sparkplug',
  ],
  // API throughput-tuned profile: keeps Sparkplug/TurboFan JIT and V8 worker threads
  // active (`--single-threaded` removed per Fable 5.2 R2 due to tail-latency/GC stalling)
  // while setting a 1024 MB old-space heap cap inside a 4 GiB container.
  'api-throughput': [
    '--max-old-space-size=1024',
  ],
};

// Keep external ONLY packages with native/problematic dynamic loading; let deno bundle
// tree-shake `@prisma/client` (eliminates unused WASM engines), `@orpc/*`, `mysql2`, `pg`, etc.
const EXTERNAL_IMPORTS: Record<string, string> = {
  'tslib': 'npm:tslib@^2.8.1',
  'web-streams-polyfill': 'npm:web-streams-polyfill@^4.0.0',
  'rdf-canonize-native': 'npm:rdf-canonize-native@^2.0.0',
  'ioredis': 'npm:ioredis@^5',
};

const BUNDLE_EXTERNAL_PACKAGES = Object.keys(EXTERNAL_IMPORTS);

interface BuildOptions {
  readonly projectRoot: string;
  readonly provider: ProviderKind;
  readonly v8Profile: V8ProfileName;
  readonly outPath: string;
  readonly target?: string;
  readonly keepBundle: boolean;
}

function buildTempCompileConfig(provider: ProviderKind): string {
  const dbMember = provider === 'mysql' ? './database/mysql' : './database/postgres';
  return JSON.stringify(
    {
      version: '1.0.0',
      nodeModulesDir: 'none',
      workspace: ['./contracts', dbMember, './services/chirps'],
      catalog: { zod: '^4.6.7' },
      imports: EXTERNAL_IMPORTS,
      minimumDependencyAge: {
        age: 'P1D',
        exclude: [
          'jsr:@netscript/config',
          'jsr:@netscript/contracts',
          'jsr:@netscript/database',
          'jsr:@netscript/kv',
          'jsr:@netscript/logger',
          'jsr:@netscript/prisma-adapter-mysql',
          'jsr:@netscript/sdk',
          'jsr:@netscript/service',
          'jsr:@netscript/telemetry',
        ],
      },
      unstable: ['kv', 'raw-imports', 'sloppy-imports'],
      compilerOptions: {
        strict: true,
      },
    },
    null,
    2,
  );
}

/** Apply `compile-bundler.ts` CJS shim fix and bare external -> `npm:` specifier rewrite. */
function patchBundleJs(
  source: string,
): { readonly code: string; readonly shimPatched: boolean; readonly importsRewritten: number } {
  let content = source;
  let shimPatched = false;

  // Fix 1 (`compile-bundler.ts`): patch esbuild's broken minified CJS shim back to createRequire.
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

  // Fix 2 (`compile-bundler.ts`): replace longest specifiers first so `mysql2/promise`
  // is rewritten before `mysql2`.
  let importsRewritten = 0;
  const entries = Object.entries(EXTERNAL_IMPORTS).sort((a, b) => b[0].length - a[0].length);
  for (const [pkg, npmSpecifier] of entries) {
    const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const bareImport = new RegExp(
      `((?:import\\s*[^(][^;]*?from\\s*|import\\s*\\())(["'])${escaped}\\2`,
      'g',
    );
    const next = content.replace(bareImport, (_m, prefix: string, quote: string) => {
      importsRewritten++;
      return `${prefix}${quote}${npmSpecifier}${quote}`;
    });
    content = next;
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

export async function buildCompiledBinary(opts: BuildOptions): Promise<{
  readonly bundlePath: string;
  readonly bundleSizeBytes: number;
  readonly binaryPath: string;
  readonly binarySizeBytes: number;
  readonly bundleDurationMs: number;
  readonly compileDurationMs: number;
  readonly shimPatched: boolean;
  readonly importsRewritten: number;
  readonly wasmEnginesDetected: readonly string[];
}> {
  const suffix = `${opts.provider}-${opts.v8Profile}`;
  const compileConfigName = `.compile-${suffix}.json`;
  const compileConfigPath = join(opts.projectRoot, compileConfigName);
  const bundleName = `.bundle-${suffix}.js`;
  const bundlePath = join(opts.projectRoot, bundleName);
  const entrypoint = opts.provider === 'mysql'
    ? 'services/chirps/src/cli.mysql.ts'
    : 'services/chirps/src/cli.pg.ts';

  await Deno.mkdir(dirname(opts.outPath), { recursive: true });
  await Deno.writeTextFile(compileConfigPath, buildTempCompileConfig(opts.provider));

  const externalFlags = BUNDLE_EXTERNAL_PACKAGES.flatMap((pkg) => ['--external', pkg]);

  try {
    const tBundle0 = performance.now();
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
        entrypoint,
      ],
      'deno bundle',
    );
    const bundleDurationMs = performance.now() - tBundle0;

    const rawBundle = await Deno.readTextFile(bundlePath);
    const patched = patchBundleJs(rawBundle);
    if (patched.shimPatched || patched.importsRewritten > 0) {
      await Deno.writeTextFile(bundlePath, patched.code);
    }

    const bundleSizeBytes = (await Deno.stat(bundlePath)).size;
    const wasmEnginesDetected = ['mysql', 'postgresql', 'sqlite', 'cockroachdb', 'sqlserver']
      .filter((engine) => patched.code.includes(`"activeProvider":"${engine}"`));

    const v8Flags = V8_PROFILES[opts.v8Profile].join(',');
    const compileArgs = [
      'compile',
      `--config=${compileConfigName}`,
      '--no-lock',
      '--no-check',
      '--quiet',
      '--unstable-raw-imports',
      '--unstable-kv',
      '--unstable-no-legacy-abort',
      '--exclude-unused-npm',
      `--v8-flags=${v8Flags}`,
      '-A',
      ...(opts.target ? [`--target=${opts.target}`] : []),
      `--output=${opts.outPath}`,
      bundleName,
    ];

    const tCompile0 = performance.now();
    await runDeno(opts.projectRoot, compileArgs, 'deno compile');
    const compileDurationMs = performance.now() - tCompile0;

    const binarySizeBytes = (await Deno.stat(opts.outPath)).size;

    return {
      bundlePath,
      bundleSizeBytes,
      binaryPath: opts.outPath,
      binarySizeBytes,
      bundleDurationMs: Number(bundleDurationMs.toFixed(1)),
      compileDurationMs: Number(compileDurationMs.toFixed(1)),
      shimPatched: patched.shimPatched,
      importsRewritten: patched.importsRewritten,
      wasmEnginesDetected,
    };
  } finally {
    await Deno.remove(compileConfigPath).catch(() => {});
    if (!opts.keepBundle) {
      await Deno.remove(bundlePath).catch(() => {});
    }
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ['provider', 'v8-profile', 'out', 'target', 'root'],
    boolean: ['keep-bundle'],
    default: {
      provider: 'mysql',
      'v8-profile': 'api-throughput',
      'keep-bundle': false,
    },
  });

  const provider = args.provider === 'postgres' ? 'postgres' : 'mysql';
  const v8Profile = args['v8-profile'] === 'service-default'
    ? 'service-default'
    : 'api-throughput';
  const projectRoot = resolve(
    args.root ?? new URL('..', import.meta.url).pathname.replace(/\/$/, ''),
  );
  const outPath = resolve(
    projectRoot,
    args.out ?? `dist/chirper-${provider}-${v8Profile}`,
  );

  const summary = await buildCompiledBinary({
    projectRoot,
    provider,
    v8Profile,
    outPath,
    target: args.target,
    keepBundle: Boolean(args['keep-bundle']),
  });

  console.log(JSON.stringify({
    provider,
    v8Profile,
    v8Flags: V8_PROFILES[v8Profile],
    ...summary,
    bundleSizeMiB: Number((summary.bundleSizeBytes / (1024 * 1024)).toFixed(2)),
    binarySizeMiB: Number((summary.binarySizeBytes / (1024 * 1024)).toFixed(2)),
  }, null, 2));
}
