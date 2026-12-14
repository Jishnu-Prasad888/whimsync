import Redis, { type RedisOptions } from "ioredis";

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error(
    "Missing required environment variable: REDIS_URL inside apps/worker. Please ensure your .env file is loaded.",
  );
}

export const redisOptions: RedisOptions = {
  maxRetriesPerRequest: null, // Required by BullMQ workers
  // No `lazyConnect`: BullMQ would then call `connect()` itself and keep the
  // rejection if Redis is down at boot, so workers would stay alive without ever
  // taking a job. Without it ioredis reconnects in the background.
};

export const redisConnection = new Redis(redisUrl, redisOptions);
