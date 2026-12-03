import { join } from 'jsr:@std/path@^1';

interface CpuProfileNode {
  id: number;
  callFrame: {
    functionName: string;
    scriptId: string;
    url: string;
    lineNumber: number;
    columnNumber: number;
  };
  hitCount?: number;
  children?: number[];
}

interface CpuProfile {
  nodes: CpuProfileNode[];
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

function shortUrl(url: string): string {
  if (!url) return '(native/root)';
  const jsrIdx = url.indexOf('jsr.io/');
  if (jsrIdx >= 0) return url.slice(jsrIdx);
  const npmIdx = url.indexOf('node_modules/');
  if (npmIdx >= 0) return url.slice(npmIdx);
  const extIdx = url.indexOf('ext:');
  if (extIdx >= 0) return url;
  return url.split('/').slice(-2).join('/');
}

function categorize(fn: string, url: string): string {
  if (fn === '(idle)' || fn === '(program)') return 'idle_or_program';
  if (fn === '(garbage collector)') return 'v8_gc';
  const u = url.toLowerCase();
  const f = fn.toLowerCase();
  if (u.includes('@opentelemetry') || u.includes('@hono/otel') || u.includes('telemetry')) {
    return 'telemetry_otel';
  }
  if (u.includes('async_hooks') || f.includes('asynclocalstorage')) {
    return 'async_local_storage';
  }
  if (u.includes('@netscript/logger') || f.includes('logauthdecision') || f.includes('logger')) {
    return 'logging';
  }
  if (
    u.includes('@netscript/service') && (u.includes('/auth/') || f.includes('auth') || f.includes('hashsubject')) ||
    f.includes('verifyhs256') || f.includes('base64url') || f.includes('constanttimecredential') ||
    u.includes('deno_crypto') || u.includes('subtle')
  ) {
    return 'auth_crypto';
  }
  if (u.includes('@orpc/') || f.includes('coercion') || f.includes('corsplugin')) {
    return 'orpc_wire_rpc';
  }
  if (u.includes('/zod/') || u.includes('zod')) {
    return 'zod_validation';
  }
  if (u.includes('@hono/hono') || u.includes('hono')) {
    return 'hono_router_ctx';
  }
  if (u.startsWith('ext:deno_http') || u.startsWith('ext:deno_fetch') || u.startsWith('ext:deno_web') || u.startsWith('ext:deno_net') || u.startsWith('ext:core')) {
    return 'deno_runtime_http_io';
  }
  if (f.includes('json.parse') || f.includes('json.stringify') || f === 'parse' || f === 'stringify') {
    return 'json_serde';
  }
  return 'app_js_other';
}

export function analyzeProfile(profile: CpuProfile, totalReqs: number, durationMs: number) {
  const nodeMap = new Map<number, CpuProfileNode>();
  const parentMap = new Map<number, number>();
  for (const n of profile.nodes) {
    nodeMap.set(n.id, n);
    for (const c of n.children ?? []) {
      parentMap.set(c, n.id);
    }
  }

  const selfHits = new Map<number, number>();
  const totalHits = new Map<number, number>();
  const samples = profile.samples ?? [];
  const totalSampleCount = samples.length || profile.nodes.reduce((s, n) => s + (n.hitCount ?? 0), 0);

  if (samples.length > 0) {
    for (const nid of samples) {
      selfHits.set(nid, (selfHits.get(nid) ?? 0) + 1);
      const seen = new Set<number>();
      let cur: number | undefined = nid;
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        totalHits.set(cur, (totalHits.get(cur) ?? 0) + 1);
        cur = parentMap.get(cur);
      }
    }
  } else {
    for (const n of profile.nodes) {
      if (n.hitCount) selfHits.set(n.id, n.hitCount);
    }
  }

  // Exclude (idle) for active CPU breakdown, while keeping raw total
  const idleHits = Array.from(selfHits.entries()).reduce((acc, [id, hits]) => {
    const fn = nodeMap.get(id)?.callFrame.functionName ?? '';
    return fn === '(idle)' ? acc + hits : acc;
  }, 0);
  const activeHits = Math.max(1, totalSampleCount - idleHits);

  // Aggregate by (functionName, shortUrl, lineNumber)
  type Agg = {
    functionName: string;
    url: string;
    line: number;
    category: string;
    selfHits: number;
    totalHits: number;
  };
  const byFrame = new Map<string, Agg>();
  const catHits = new Map<string, number>();

  for (const n of profile.nodes) {
    const sh = selfHits.get(n.id) ?? 0;
    const th = totalHits.get(n.id) ?? 0;
    if (sh === 0 && th === 0) continue;
    const fn = n.callFrame.functionName || '(anonymous)';
    const url = shortUrl(n.callFrame.url);
    const cat = categorize(fn, n.callFrame.url);
    if (sh > 0 && fn !== '(idle)') {
      catHits.set(cat, (catHits.get(cat) ?? 0) + sh);
    }
    const key = `${fn}@${url}:${n.callFrame.lineNumber}`;
    const existing = byFrame.get(key) ?? {
      functionName: fn,
      url,
      line: n.callFrame.lineNumber,
      category: cat,
      selfHits: 0,
      totalHits: 0,
    };
    existing.selfHits += sh;
    existing.totalHits += th;
    byFrame.set(key, existing);
  }

  const allFrames = Array.from(byFrame.values());
  const topSelf = allFrames
    .filter((f) => f.functionName !== '(idle)')
    .sort((a, b) => b.selfHits - a.selfHits)
    .slice(0, 25)
    .map((f) => ({
      ...f,
      selfPctActive: Number(((f.selfHits / activeHits) * 100).toFixed(2)),
      selfUsPerReq: Number((((f.selfHits / activeHits) * durationMs * 1000) / Math.max(1, totalReqs)).toFixed(2)),
    }));

  const topTotal = allFrames
    .filter((f) => f.functionName !== '(idle)' && f.functionName !== '(root)')
    .sort((a, b) => b.totalHits - a.totalHits)
    .slice(0, 25)
    .map((f) => ({
      ...f,
      totalPctActive: Number(((f.totalHits / activeHits) * 100).toFixed(2)),
    }));

  const categoryBreakdown = Array.from(catHits.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([category, hits]) => ({
      category,
      hits,
      pctActive: Number(((hits / activeHits) * 100).toFixed(2)),
      usPerReq: Number((((hits / activeHits) * durationMs * 1000) / Math.max(1, totalReqs)).toFixed(2)),
    }));

  return {
    totalSamples: totalSampleCount,
    idleHits,
    activeHits,
    durationMs: Number(durationMs.toFixed(1)),
    requests: totalReqs,
    rps: Number(((totalReqs / durationMs) * 1000).toFixed(2)),
    usPerReqBudget: Number(((durationMs * 1000) / Math.max(1, totalReqs)).toFixed(2)),
    categoryBreakdown,
    topSelf,
    topTotal,
  };
}

if (import.meta.main) {
  const [file, reqsStr, durStr] = Deno.args;
  const raw = JSON.parse(await Deno.readTextFile(file)) as CpuProfile;
  const summary = analyzeProfile(raw, Number(reqsStr ?? 1), Number(durStr ?? 1000));
  console.log(JSON.stringify(summary, null, 2));
}
