#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PG_NAME="${PG_NAME:-spike-prisma8-repro-pg}"
PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-15432}"
CPUSET_ARGS=()
if [ -n "${PG_CPUSET:-}" ]; then
  CPUSET_ARGS=(--cpuset-cpus="${PG_CPUSET}")
fi

cleanup() {
  docker rm -f "$PG_NAME" >/dev/null 2>&1 || true
  rm -rf /tmp/prisma8-prof-* >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker rm -f "$PG_NAME" >/dev/null 2>&1 || true
docker run -d \
  --name "$PG_NAME" \
  --cpus=4.0 "${CPUSET_ARGS[@]}" \
  --memory=2g --memory-swap=2g \
  -p "${PG_PORT}:5432" \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=bench \
  postgres:18 >/dev/null

for _ in $(seq 1 60); do
  if docker exec "$PG_NAME" pg_isready -U postgres -d bench >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@${PG_HOST}:${PG_PORT}/bench}"
cd "$SCRIPT_DIR"

echo "=== 1. Deno 2.9.8 Standalone Throughput (c=16, 4s/mode) ==="
RUNTIME_LABEL="deno-2.9.8" deno run -A repro-read-perf.ts --mode=all --concurrency=16 --duration-ms=4000

echo "=== 2. Node $(node -v) Standalone Throughput (c=16, 4s/mode) ==="
RUNTIME_LABEL="node-$(node -v)" node --experimental-strip-types repro-read-perf.ts --mode=all --concurrency=16 --duration-ms=4000

echo "=== 3. Deno V8 CPU Profiles (plain-pk, prepared-plain-pk, include-pk, include-page) ==="
for mode in plain-pk prepared-plain-pk include-pk include-page; do
  profdir="/tmp/prisma8-prof-${mode}"
  rm -rf "$profdir" && mkdir -p "$profdir"
  deno run -A --cpu-prof --cpu-prof-dir="$profdir" --cpu-prof-interval=250 \
    repro-read-perf.ts --mode="$mode" --concurrency=16 --duration-ms=5000 >/dev/null
  echo "--- CPU Profile: $mode ---"
  deno eval '
    const dir = Deno.args[0];
    const scriptPrefix = "file://" + Deno.args[1].replace(/\/$/, "") + "/";
    const files = [...Deno.readDirSync(dir)].filter((f) => f.name.endsWith(".cpuprofile"));
    const prof = JSON.parse(Deno.readTextFileSync(dir + "/" + files[0].name));
    const nodes = new Map(prof.nodes.map((n: any) => [n.id, n]));
    const selfCounts = new Map<string, { fn: string; url: string; line: number; hits: number }>();
    let totalHits = 0;
    for (const id of prof.samples ?? []) {
      totalHits++;
      const n = nodes.get(id) as any;
      if (!n) continue;
      const cf = n.callFrame;
      let url = (cf.url || "(native)").replace(/^.*\/node_modules\//, "node_modules/");
      if (url.startsWith(scriptPrefix)) url = "prisma8-pkg/" + url.slice(scriptPrefix.length);
      const key = `${cf.functionName || "(anon)"}@${url}:${cf.lineNumber}`;
      const cur = selfCounts.get(key) ?? { fn: cf.functionName || "(anon)", url, line: cf.lineNumber, hits: 0 };
      cur.hits++;
      selfCounts.set(key, cur);
    }
    const top = [...selfCounts.values()].sort((a, b) => b.hits - a.hits).slice(0, 18);
    console.log("totalSamples:", totalHits);
    for (const t of top) {
      const pct = ((t.hits / Math.max(1, totalHits)) * 100).toFixed(1);
      console.log(`  ${pct.padStart(5)}% (${String(t.hits).padStart(4)})  ${t.fn}  [${t.url}:${t.line}]`);
    }
  ' "$profdir" "$SCRIPT_DIR"
done
