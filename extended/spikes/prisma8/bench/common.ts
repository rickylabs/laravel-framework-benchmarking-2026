import { getDockerHost, parseCpuPct, parseSizeToMiB, runCmd } from '../../../../harness/docker.ts';

export const SPIKE_PREFIX = 'spike-prisma8';
export const DIND_HOSTNAME = new URL(getDockerHost().replace(/^tcp:\/\//, 'http://')).hostname;

export interface SpikeResourceStat {
  tsMs: number;
  role: string;
  container: string;
  cpuPct: number;
  memMiB: number;
}

export async function cleanupSpikeResources(): Promise<void> {
  const ps = await runCmd(['docker', 'ps', '-aq', '--filter', `name=${SPIKE_PREFIX}`]);
  const ids = ps.stdout.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  if (ids.length > 0) {
    await runCmd(['docker', 'rm', '-f', ...ids]);
  }
  const nets = await runCmd(['docker', 'network', 'ls', '-q', '--filter', `name=${SPIKE_PREFIX}`]);
  for (const netId of nets.stdout.split(/\s+/).map((s) => s.trim()).filter(Boolean)) {
    await runCmd(['docker', 'network', 'rm', netId]);
  }
  const vols = await runCmd(['docker', 'volume', 'ls', '-q', '--filter', `name=${SPIKE_PREFIX}`]);
  const volIds = vols.stdout.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  if (volIds.length > 0) {
    await runCmd(['docker', 'volume', 'rm', '-f', ...volIds]);
  }
}

export async function getPublishedPort(container: string, containerPort: number): Promise<number> {
  const res = await runCmd(['docker', 'port', container, `${containerPort}/tcp`]);
  if (res.code !== 0) {
    throw new Error(`docker port ${container} ${containerPort} failed: ${res.stderr}`);
  }
  const line = res.stdout.trim().split('\n')[0] ?? '';
  const m = line.match(/:(\d+)\s*$/);
  if (!m) throw new Error(`Cannot parse docker port output: ${res.stdout}`);
  return Number.parseInt(m[1], 10);
}

export async function getImageMetrics(image: string): Promise<{ bytes: number; mb: number; mib: number }> {
  const res = await runCmd(['docker', 'image', 'inspect', '--format', '{{.Size}}', image]);
  if (res.code !== 0) {
    throw new Error(`docker image inspect ${image} failed: ${res.stderr}`);
  }
  const bytes = Number.parseInt(res.stdout.trim(), 10);
  return {
    bytes,
    mb: Number((bytes / 1_000_000).toFixed(2)),
    mib: Number((bytes / (1024 * 1024)).toFixed(2)),
  };
}

export async function waitForHttpStatus(url: string, expected = 200, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      await r.arrayBuffer();
      if (r.status === expected) return;
      last = `HTTP ${r.status}`;
    } catch (err) {
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url} == ${expected} (last: ${last})`);
}

export async function sampleContainers(
  targets: { name: string; role: string }[],
): Promise<SpikeResourceStat[]> {
  if (targets.length === 0) return [];
  const res = await runCmd([
    'docker',
    'stats',
    '--no-stream',
    '--format',
    '{{json .}}',
    ...targets.map((t) => t.name),
  ]);
  if (res.code !== 0) return [];
  const roleByName = new Map(targets.map((t) => [t.name, t.role]));
  const tsMs = Date.now();
  const out: SpikeResourceStat[] = [];
  for (const line of res.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { Name?: string; CPUPerc?: string; MemUsage?: string };
      const name = parsed.Name ?? '';
      const role = roleByName.get(name);
      if (!role) continue;
      out.push({
        tsMs,
        role,
        container: name,
        cpuPct: parseCpuPct(parsed.CPUPerc ?? '0%'),
        memMiB: parseSizeToMiB(parsed.MemUsage ?? '0MiB'),
      });
    } catch {
      // ignore partial lines
    }
  }
  return out;
}

export function summarizeStats(samples: SpikeResourceStat[], role: string) {
  const rows = samples.filter((s) => s.role === role);
  if (rows.length === 0) return { samples: 0, peakCpuPct: null, avgCpuPct: null, peakMemMiB: null, avgMemMiB: null };
  const cpus = rows.map((r) => r.cpuPct);
  const mems = rows.map((r) => r.memMiB);
  const peakCpu = Math.max(...cpus);
  const avgCpu = cpus.reduce((a, b) => a + b, 0) / cpus.length;
  const peakMem = Math.max(...mems);
  const avgMem = mems.reduce((a, b) => a + b, 0) / mems.length;
  return {
    samples: rows.length,
    peakCpuPct: Number(peakCpu.toFixed(2)),
    avgCpuPct: Number(avgCpu.toFixed(2)),
    peakMemMiB: Number(peakMem.toFixed(2)),
    avgMemMiB: Number(avgMem.toFixed(2)),
  };
}
