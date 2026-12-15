import { afterEach, expect, test } from "bun:test";
import { redisStartingLater } from "@whimsync/core/testing";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";
import { redisOptions } from "../config/redis";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("a worker started while Redis is down takes jobs once it is up", async () => {
  const redis = redisStartingLater();
  cleanups.push(redis.stop);
  const shared = new Redis(redis.url, redisOptions);
  cleanups.push(() => shared.disconnect());
  // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
  const connection = shared as any;
  const name = `test-startup-${crypto.randomUUID()}`;

  const taken = Promise.withResolvers<unknown>();
  const refused = Promise.withResolvers<void>();
  // A queue and a worker on one connection, as in production
  const queue = new Queue(name, { connection });
  const worker = new Worker(name, async (job) => taken.resolve(job.data), {
    connection,
  });
  queue.on("error", () => {});
  worker.on("error", () => refused.resolve());
  cleanups.push(async () => {
    await worker.close(true);
    await queue.close();
  });

  await refused.promise;
  redis.start();

  // Added over its own connection, so only the worker's recovery is tested
  const direct = new Redis(process.env.REDIS_URL as string, {
    maxRetriesPerRequest: null,
  });
  cleanups.push(() => direct.disconnect());
  // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
  const producer = new Queue(name, { connection: direct as any });
  cleanups.push(() => producer.obliterate({ force: true }));
  await producer.add("job", { n: 1 });

  const outcome = await Promise.race([
    taken.promise,
    Bun.sleep(8000).then(() => "the worker never took the job"),
  ]);
  expect(outcome).toEqual({ n: 1 });
  await queue.waitUntilReady();
}, 15_000);
