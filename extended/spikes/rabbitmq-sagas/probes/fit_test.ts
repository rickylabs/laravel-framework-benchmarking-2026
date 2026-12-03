import { Buffer } from "node:buffer";
import { connect } from "amqplib";
import { RabbitMqTransport } from "npm:@saga-bus/transport-rabbitmq@0.2.2";
import { assertEquals } from "@std/assert";

const amqpUrl = Deno.env.get("RABBITMQ_URL") ?? "amqp://guest:guest@127.0.0.1:5672";
const amqpsUrl = Deno.env.get("RABBITMQ_TLS_URL");

Deno.test("amqplib@2.4.3 TCP amqp:// connect, confirmChannel, quorum + classic, DLX+TTL, clean close", async () => {
  const conn = await connect(amqpUrl);
  const confirmCh = await conn.createConfirmChannel();

  // Assert classic queue with DLX
  await confirmCh.assertExchange("probe.dlx", "direct", { durable: true });
  await confirmCh.assertQueue("probe.dlq", { durable: true });
  await confirmCh.bindQueue("probe.dlq", "probe.dlx", "probe.work");

  await confirmCh.assertExchange("probe.ex", "direct", { durable: true });
  await confirmCh.assertQueue("probe.classic", {
    durable: true,
    arguments: {
      "x-queue-type": "classic",
      "x-dead-letter-exchange": "probe.dlx",
      "x-dead-letter-routing-key": "probe.work",
    },
  });
  await confirmCh.bindQueue("probe.classic", "probe.ex", "classic");

  // Assert quorum queue with DLX + delivery limit
  await confirmCh.assertQueue("probe.quorum", {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-dead-letter-exchange": "probe.dlx",
      "x-dead-letter-routing-key": "probe.work",
      "x-delivery-limit": 2,
    },
  });
  await confirmCh.bindQueue("probe.quorum", "probe.ex", "quorum");

  // Delayed TTL queue -> routes to probe.ex / quorum after 100ms
  await confirmCh.assertQueue("probe.delay.100", {
    durable: true,
    arguments: {
      "x-queue-type": "classic",
      "x-message-ttl": 100,
      "x-dead-letter-exchange": "probe.ex",
      "x-dead-letter-routing-key": "quorum",
      "x-expires": 30000,
    },
  });

  // Publisher confirm test
  await new Promise<void>((resolve, reject) => {
    confirmCh.publish(
      "probe.ex",
      "classic",
      Buffer.from(JSON.stringify({ ok: true })),
      { persistent: true, contentType: "application/json" },
      (err) => (err ? reject(err) : resolve()),
    );
  });

  const got = await new Promise<string>((resolve) => {
    confirmCh.consume("probe.classic", (msg) => {
      if (!msg) return;
      confirmCh.ack(msg);
      resolve(msg.content.toString("utf8"));
    });
  });
  assertEquals(JSON.parse(got).ok, true);

  // Delayed TTL delivery into Quorum queue
  const t0 = performance.now();
  await new Promise<void>((resolve, reject) => {
    confirmCh.sendToQueue(
      "probe.delay.100",
      Buffer.from(JSON.stringify({ delayed: true })),
      { persistent: true },
      (err) => (err ? reject(err) : resolve()),
    );
  });
  const gotDelayed = await new Promise<{ payload: string; elapsed: number }>((resolve) => {
    confirmCh.consume("probe.quorum", (msg) => {
      if (!msg) return;
      confirmCh.ack(msg);
      resolve({ payload: msg.content.toString("utf8"), elapsed: performance.now() - t0 });
    });
  });
  assertEquals(JSON.parse(gotDelayed.payload).delayed, true);
  if (gotDelayed.elapsed < 80) {
    throw new Error(`Expected >=80ms delay, got ${gotDelayed.elapsed}ms`);
  }

  // Quorum noAck:true check (test whether RabbitMQ 4 allows it)
  let quorumNoAckSupported = true;
  try {
    const ch2 = await conn.createChannel();
    ch2.on("error", () => {});
    const res = await ch2.consume("probe.quorum", () => {}, { noAck: true });
    await ch2.cancel(res.consumerTag);
    await ch2.close();
  } catch (e) {
    quorumNoAckSupported = false;
    console.log("quorum noAck=true rejected:", e);
  }
  console.log("quorum noAck=true supported:", quorumNoAckSupported);

  await confirmCh.close();
  await conn.close();
});

if (amqpsUrl) {
  Deno.test("amqplib@2.4.3 TLS amqps:// node:tls connect and clean close", async () => {
    const conn = await connect(amqpsUrl, { rejectUnauthorized: false });
    conn.on("error", () => {});
    const ch = await conn.createConfirmChannel();
    ch.on("error", () => {});
    await ch.assertQueue("probe.tls", { durable: true });
    await new Promise<void>((resolve, reject) => {
      ch.sendToQueue("probe.tls", Buffer.from("tls-ok"), { persistent: true }, (err) =>
        err ? reject(err) : resolve()
      );
    });
    const body = await new Promise<string>((resolve) => {
      ch.consume("probe.tls", (msg) => {
        if (!msg) return;
        ch.ack(msg);
        resolve(msg.content.toString("utf8"));
      });
    });
    assertEquals(body, "tls-ok");
    await ch.close();
    await conn.close();
  });
}

Deno.test("@saga-bus/transport-rabbitmq@0.2.2 behavior on Deno 2.9.8 + RabbitMQ 4", async () => {
  const transport = new RabbitMqTransport({
    uri: amqpUrl,
    exchange: "probe.sagabus",
    exchangeType: "topic",
  });
  await transport.start();

  // Check if delayMs works on stock RabbitMQ 4 (it sets x-delay header without x-delayed-message exchange)
  const receivedAt: number[] = [];
  await transport.subscribe({ endpoint: "StepA", concurrency: 1 }, async (_env) => {
    receivedAt.push(performance.now());
  });
  const t0 = performance.now();
  await transport.publish({ type: "StepA", id: "1" } as unknown as { type: string }, {
    endpoint: "StepA",
    delayMs: 300,
  });

  const deadline = Date.now() + 2000;
  while (receivedAt.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const actualDelay = receivedAt.length > 0 ? receivedAt[0] - t0 : -1;
  console.log("@saga-bus/transport-rabbitmq delayMs=300 actualDelayMs:", actualDelay.toFixed(2));

  await transport.stop();
});
