/**
 * Fixed-window rate limiting for server actions (security review M4).
 *
 * This module has no runtime dependencies so it can be unit tested; the Redis
 * adapter lives in `./rate-limit-server.ts`.
 */

export interface RateLimitStore {
  /** Increments `key`, expiring it after `windowSeconds`, and returns the new count. */
  increment(key: string, windowSeconds: number): Promise<number>;
}

export interface RateLimitRule {
  name: string;
  limit: number;
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/** Limits applied to actions that send email, fan out notifications or make outbound requests. */
export const RATE_LIMITS = {
  createOrganization: { name: "org-create", limit: 10, windowSeconds: 3600 },
  createInvitationPerUser: { name: "invite-user", limit: 20, windowSeconds: 3600 },
  createInvitationPerOrg: { name: "invite-org", limit: 50, windowSeconds: 3600 },
  createComment: { name: "comment-user", limit: 30, windowSeconds: 60 },
  retryWebhookDelivery: { name: "webhook-retry-org", limit: 30, windowSeconds: 3600 },
} as const satisfies Record<string, RateLimitRule>;

export const RATE_LIMIT_MESSAGE =
  "Too many requests. Please wait a few minutes and try again.";

export async function checkRateLimit(
  store: RateLimitStore,
  rule: RateLimitRule,
  subject: string,
  nowMs: number = Date.now(),
): Promise<RateLimitResult> {
  const nowSeconds = nowMs / 1000;
  const window = Math.floor(nowSeconds / rule.windowSeconds);
  const key = `ratelimit:${rule.name}:${subject}:${window}`;
  const count = await store.increment(key, rule.windowSeconds);
  return {
    allowed: count <= rule.limit,
    remaining: Math.max(0, rule.limit - count),
    retryAfterSeconds: Math.max(
      1,
      Math.ceil((window + 1) * rule.windowSeconds - nowSeconds),
    ),
  };
}

/** Per-process store, used in development and when Redis is not configured. */
export function createMemoryRateLimitStore(
  now: () => number = Date.now,
): RateLimitStore {
  const counters = new Map<string, { count: number; expiresAt: number }>();
  return {
    async increment(key, windowSeconds) {
      const current = now();
      for (const [storedKey, entry] of counters) {
        if (entry.expiresAt <= current) counters.delete(storedKey);
      }
      const entry = counters.get(key);
      if (entry) {
        entry.count += 1;
        return entry.count;
      }
      counters.set(key, { count: 1, expiresAt: current + windowSeconds * 1000 });
      return 1;
    },
  };
}
