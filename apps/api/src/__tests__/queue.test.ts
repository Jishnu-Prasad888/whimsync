import { afterEach, expect, spyOn, test } from "bun:test";
import Redis from "ioredis";
import { QUEUE_READY_TIMEOUT_MS } from "../config/constants";
import { redisOptions } from "../config/redis";
import { PipelineQueue } from "../lib/queue";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Reserves a port nothing listens on; `start` makes it forward to the real Redis. */
function redisStartingLater() {
  const target = new URL(process.env.REDIS_URL as string);
  const reserved = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const { port } = reserved;
  reserved.stop(true);

  const start = () => {
    const proxy = Bun.listen<{ upstream: Promise<Bun.Socket> }>({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(client) {
          const upstream = Bun.connect({
            hostname: target.hostname,
            port: Number(target.port) || 6379,
            socket: {
              data(_socket, bytes) {
                client.write(bytes);
              },
              close() {
                client.end();
              },
            },
          });
          client.data = { upstream };
        },
        async data(client, bytes) {
          const copy = Uint8Array.from(bytes);
          (await client.data.upstream).write(copy);
        },
        async close(client) {
          (await client.data.upstream).end();
        },
      },
    });
    cleanups.push(() => proxy.stop(true));
  };
  return { url: `redis://127.0.0.1:${port}`, start };
}

test("queues fail fast while Redis is down at boot, and recover once it is up", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => errors.mockRestore());
  const redis = redisStartingLater();
  const connection = new Redis(redis.url, redisOptions);
  cleanups.push(() => connection.disconnect());
  // Two queues on one connection, as in production
  const queues = ["a", "b"].map(
    (name) =>
      new PipelineQueue<{ n: number }>(
        `test-${name}-${crypto.randomUUID()}`,
        connection,
      ),
  );
  for (const queue of queues) queue.on("error", () => {});

  const startedAt = Date.now();
  const whileDown = await Promise.allSettled(
    queues.map((queue) => queue.add("job", { n: 1 })),
  );
  expect(whileDown.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(Date.now() - startedAt).toBeLessThan(QUEUE_READY_TIMEOUT_MS + 1000);

  redis.start();
  await Promise.all(queues.map((queue) => queue.waitUntilReady()));

  for (const queue of queues) {
    await queue.add("job", { n: 2 });
    // The rejected add must not have been enqueued after all
    const jobs = await queue.getJobs();
    expect(jobs.map((job) => job.data)).toEqual([{ n: 2 }]);
    await queue.obliterate({ force: true });
  }
}, 15_000);
