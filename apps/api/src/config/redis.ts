import Redis, { type RedisOptions } from "ioredis";

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error(
    "Missing required environment variable: REDIS_URL. Please ensure your .env file is loaded.",
  );
}

export const redisOptions: RedisOptions = {
  // The API only produces jobs (BullMQ requires `null` for workers alone). With
  // `null`, a request would hang for as long as Redis is down.
  maxRetriesPerRequest: 3,
  // No `lazyConnect`: BullMQ would then call `connect()` itself and keep the
  // rejection if Redis is down at boot, so the queue would fail until a restart.
  // Without it ioredis reconnects in the background and the queue recovers.
};

export const redisConnection = new Redis(redisUrl, redisOptions);
