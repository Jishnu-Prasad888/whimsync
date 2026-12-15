import { afterEach, expect, spyOn, test } from "bun:test";
import { redisStartingLater } from "@whimsync/core/testing";
import Redis from "ioredis";
import { QUEUE_READY_TIMEOUT_MS } from "../config/constants";
import { redisOptions } from "../config/redis";
import { PipelineQueue } from "../lib/queue";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("queues fail fast while Redis is down at boot, and recover once it is up", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => errors.mockRestore());
  const redis = redisStartingLater();
  cleanups.push(redis.stop);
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
