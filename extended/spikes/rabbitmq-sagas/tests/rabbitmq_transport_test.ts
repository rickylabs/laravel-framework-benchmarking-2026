import { assertEquals, assertGreaterOrEqual } from "@std/assert";
import { createRabbitMqSagaTransport } from "../src/rabbitmq-transport.ts";

const rabbitUrl = Deno.env.get("RABBITMQ_URL") ??
  "amqp://guest:guest@127.0.0.1:5672";

for (const queueType of ["classic", "quorum"] as const) {
  Deno.test(`RabbitMqSagaTransport [${queueType}]: publish, subscribe, ack, delayed TTL, DLQ`, async () => {
    const prefix = `test.${queueType}.${Date.now()}`;
    const transport = createRabbitMqSagaTransport({
      url: rabbitUrl,
      queueType,
      exchangePrefix: prefix,
      queuePrefix: prefix,
      confirmMode: "per-message",
      prefetch: 8,
      maxDeliveries: 3,
    });

    await transport.start();
    try {
      // 1. Immediate publish & consume
      const received: string[] = [];
      const sub1 = await transport.subscribe("orders", async (env, ack) => {
        received.push(String((env.message.payload as { id: string }).id));
        await ack.ack();
      });
      await transport.publish("orders", {
        type: "OrderCreated",
        payload: { id: "o-1" },
      });
      const deadline1 = Date.now() + 5000;
      while (received.length < 1 && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assertEquals(received, ["o-1"]);
      await sub1.unsubscribe();

      // 2. Delayed publish (non-power-of-2 260ms -> 200ms + 50ms hops)
      const delayedAt: number[] = [];
      const t0 = performance.now();
      const sub2 = await transport.subscribe("delayed", async (_env, ack) => {
        delayedAt.push(performance.now() - t0);
        await ack.ack();
      });
      await transport.publishDelayed(
        "delayed",
        { type: "StepDelayed", payload: { step: 2 } },
        260,
      );
      const deadline2 = Date.now() + 5000;
      while (delayedAt.length < 1 && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assertEquals(delayedAt.length, 1);
      assertGreaterOrEqual(delayedAt[0], 230);
      await sub2.unsubscribe();

      // 3. Explicit nack -> DLQ
      let dlqTriggerCount = 0;
      const sub3 = await transport.subscribe("poison", async (_env, ack) => {
        dlqTriggerCount++;
        await ack.nack("invalid_payload");
      });
      await transport.publish("poison", {
        type: "PoisonEvent",
        payload: { bad: true },
      });
      const deadline3 = Date.now() + 5000;
      while (
        (await transport.getDeadLetterLength("poison")) < 1 &&
        Date.now() < deadline3
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assertEquals(dlqTriggerCount, 1);
      assertEquals(await transport.getDeadLetterLength("poison"), 1);
      await sub3.unsubscribe();

      // 4. Handler error retries up to maxDeliveries=3 then DLQ
      let failAttempts = 0;
      const sub4 = await transport.subscribe("flaky", () => {
        failAttempts++;
        return Promise.reject(new Error("boom"));
      });
      await transport.publish("flaky", {
        type: "FlakyEvent",
        payload: { x: 1 },
      });
      const deadline4 = Date.now() + 5000;
      while (
        (await transport.getDeadLetterLength("flaky")) < 1 &&
        Date.now() < deadline4
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assertEquals(failAttempts, 3);
      assertEquals(await transport.getDeadLetterLength("flaky"), 1);
      await sub4.unsubscribe();
    } finally {
      await transport.stop();
    }
  });
}

Deno.test("RabbitMqSagaTransport [batched]: concurrent group-commit confirms", async () => {
  const prefix = `test.batched.${Date.now()}`;
  const transport = createRabbitMqSagaTransport({
    url: rabbitUrl,
    queueType: "classic",
    exchangePrefix: prefix,
    queuePrefix: prefix,
    confirmMode: "batched",
    batchConfirmWindowMs: 0,
    batchConfirmSize: 16,
    prefetch: 16,
  });
  await transport.start();
  try {
    let count = 0;
    await transport.subscribe("batch", async (_env, ack) => {
      count++;
      await ack.ack();
    });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        transport.publish("batch", { type: "BatchMsg", payload: { i } })
      ),
    );
    const deadline = Date.now() + 5000;
    while (count < 20 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assertEquals(count, 20);
  } finally {
    await transport.stop();
  }
});
