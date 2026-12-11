import crypto from "node:crypto";

const EXTEND_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export interface SourceLockRedis {
  set(
    key: string,
    value: string,
    pxToken: "PX",
    ttlMs: number,
    nxToken: "NX",
  ): Promise<string | null>;
  eval(
    script: string,
    numKeys: number,
    key: string,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

export const sourceLockKey = (workspaceId: string, sourceId: string) =>
  `dream-lock:${workspaceId}:${sourceId}`;

/**
 * Acquires a non-blocking per-source lease in Redis and renews it while held.
 * Returns a `release` callback, or `null` when another worker owns the source.
 */
export async function acquireSourceLock(
  redis: SourceLockRedis,
  workspaceId: string,
  sourceId: string,
  ttlMs: number,
): Promise<(() => Promise<void>) | null> {
  const key = sourceLockKey(workspaceId, sourceId);
  const token = crypto.randomUUID();
  const acquired = await redis.set(key, token, "PX", ttlMs, "NX");
  if (acquired !== "OK") return null;

  const renewEveryMs = Math.max(1_000, Math.floor(ttlMs / 3));
  const timer = setInterval(() => {
    void redis.eval(EXTEND_LOCK_LUA, 1, key, token, ttlMs).catch((err) => {
      console.warn(`[SourceLock] Failed to extend lock ${key}:`, err);
    });
  }, renewEveryMs);
  timer.unref();

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    try {
      await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
    } catch (err) {
      console.warn(`[SourceLock] Failed to release lock ${key}:`, err);
    }
  };
}
