import "server-only";
import { getRedis } from "@/lib/redis/client";
import {
  checkRateLimit,
  createMemoryRateLimitStore,
  RATE_LIMIT_MESSAGE,
  type RateLimitRule,
  type RateLimitStore,
} from "@/lib/security/rate-limit";

const memoryStore = createMemoryRateLimitStore();

function getStore(): RateLimitStore {
  const redis = getRedis();
  if (!redis) return memoryStore;
  return {
    async increment(key, windowSeconds) {
      const pipeline = redis.pipeline();
      pipeline.incr(key);
      pipeline.expire(key, windowSeconds);
      const [count] = await pipeline.exec<[number, number]>();
      return Number(count);
    },
  };
}

/**
 * Returns an error message when `subject` has exceeded `rule`, otherwise null.
 * A Redis outage does not block users: the check is skipped and logged.
 */
export async function enforceRateLimit(
  rule: RateLimitRule,
  subject: string,
): Promise<string | null> {
  try {
    const result = await checkRateLimit(getStore(), rule, subject);
    return result.allowed ? null : RATE_LIMIT_MESSAGE;
  } catch (error) {
    console.error(
      `[rate-limit] ${rule.name} check failed:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
