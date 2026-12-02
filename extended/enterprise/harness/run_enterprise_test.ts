import { assertEquals, assertThrows } from "jsr:@std/assert@^1.0.14";
import {
  evaluateSloPass,
  extractHostFromDockerHost,
  getCpuPlan,
  resolveDockerHost,
  resolveStack,
} from "./run-enterprise.ts";

const ALLOWED_CPUS = new Set([2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15]);

function assertAllowedCpuSet(cpuSet: string): void {
  for (const part of cpuSet.split(",")) {
    const n = Number(part);
    if (!ALLOWED_CPUS.has(n)) {
      throw new Error(`Disallowed DinD CPU '${part}' in cpuset '${cpuSet}'`);
    }
  }
}

Deno.test("getCpuPlan enforces strict allowed DinD CPUs for 1, 2, 4 vCPUs", () => {
  const p1 = getCpuPlan(1);
  assertEquals(p1.appCpuSet, "2");
  assertEquals(p1.appCpus, "1.0");
  assertEquals(p1.infraCpuSet, "4,5,12,13");
  assertEquals(p1.proxyCpuSet, "6,14");
  assertEquals(p1.k6CpuSet, "7,15");
  assertAllowedCpuSet(p1.appCpuSet);
  assertAllowedCpuSet(p1.infraCpuSet);
  assertAllowedCpuSet(p1.proxyCpuSet);
  assertAllowedCpuSet(p1.k6CpuSet);

  const p2 = getCpuPlan(2);
  assertEquals(p2.appCpuSet, "2,3");
  assertEquals(p2.appCpus, "2.0");
  assertAllowedCpuSet(p2.appCpuSet);

  const p4 = getCpuPlan(4);
  assertEquals(p4.appCpuSet, "2,3,10,11");
  assertEquals(p4.appCpus, "4.0");
  assertAllowedCpuSet(p4.appCpuSet);

  assertThrows(() => getCpuPlan(3));
});

Deno.test("resolveDockerHost ignores netscript-dind fallback and parses hostname", () => {
  const prev = Deno.env.get("DOCKER_HOST");
  try {
    Deno.env.set("DOCKER_HOST", "tcp://netscript-dind:2375");
    assertEquals(resolveDockerHost(), "tcp://framework-bench-dind:2375");
    assertEquals(
      extractHostFromDockerHost("tcp://framework-bench-dind:2375"),
      "framework-bench-dind",
    );
    assertEquals(
      resolveDockerHost("tcp://custom-dind:2375"),
      "tcp://custom-dind:2375",
    );
  } finally {
    if (prev !== undefined) Deno.env.set("DOCKER_HOST", prev);
    else Deno.env.delete("DOCKER_HOST");
  }
});

Deno.test("resolveStack resolves all 3 pre-registered Phase E stacks", async () => {
  for (const id of ["netscript", "encore", "laravel-rust"]) {
    const stack = await resolveStack(id);
    assertEquals(stack.id, id);
    assertEquals(stack.commands.migrate, ["migrate"]);
    assertEquals(stack.commands.migrateV2, ["migrate-v2"]);
    assertEquals(stack.commands.serveChirps, ["serve-chirps"]);
    assertEquals(stack.commands.serveBff, ["serve-bff"]);
  }
});

Deno.test("evaluateSloPass gates on deliveryRatio, droppedRatio, generator saturation, and outbox drain", () => {
  const base = {
    p99Ms: 25,
    errRate: 0,
    targetRps: 1000,
    achievedRps: 995,
    totalReqs: 59700,
    droppedIterations: 10,
    k6PeakCpuPct: 120,
    proxyPeakCpuPct: 140,
    outboxPendingAfterDrain: 0,
    k6ExitCode: 0,
  };
  const pass = evaluateSloPass(base);
  assertEquals(pass.sloPassed, true);
  assertEquals(pass.generatorSaturated, false);

  assertEquals(
    evaluateSloPass({ ...base, achievedRps: 970 }).sloPassed,
    false,
  );
  assertEquals(
    evaluateSloPass({ ...base, droppedIterations: 500 }).sloPassed,
    false,
  );
  const satK6 = evaluateSloPass({ ...base, k6PeakCpuPct: 185 });
  assertEquals(satK6.generatorSaturated, true);
  assertEquals(satK6.sloPassed, false);
  const satProxy = evaluateSloPass({ ...base, proxyPeakCpuPct: 190 });
  assertEquals(satProxy.generatorSaturated, true);
  assertEquals(satProxy.sloPassed, false);
  assertEquals(
    evaluateSloPass({ ...base, outboxPendingAfterDrain: 3 }).sloPassed,
    false,
  );
  assertEquals(evaluateSloPass({ ...base, p99Ms: 101 }).sloPassed, false);
});
