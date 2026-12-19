import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkRateLimit,
  createMemoryRateLimitStore,
  RATE_LIMITS,
} from "#security/rate-limit";

// Security review M4.
describe("checkRateLimit", () => {
  const rule = { name: "test", limit: 3, windowSeconds: 60 };

  it("allows requests up to the limit and refuses the next one", async () => {
    const clock = 1_000_000;
    const store = createMemoryRateLimitStore(() => clock);
    const results = [];
    for (let i = 0; i < 4; i++) {
      results.push(await checkRateLimit(store, rule, "user-1", clock));
    }
    assert.deepEqual(
      results.map((r) => r.allowed),
      [true, true, true, false],
    );
    assert.equal(results[3].remaining, 0);
    assert.ok(results[3].retryAfterSeconds >= 1);
    assert.ok(results[3].retryAfterSeconds <= 60);
  });

  it("counts subjects separately", async () => {
    const store = createMemoryRateLimitStore();
    const now = 5_000_000;
    for (let i = 0; i < 3; i++) await checkRateLimit(store, rule, "a", now);
    assert.equal((await checkRateLimit(store, rule, "a", now)).allowed, false);
    assert.equal((await checkRateLimit(store, rule, "b", now)).allowed, true);
  });

  it("starts a fresh window once the previous one ends", async () => {
    let clock = 60_000 * 100;
    const store = createMemoryRateLimitStore(() => clock);
    for (let i = 0; i < 4; i++) await checkRateLimit(store, rule, "a", clock);
    clock += 60_000;
    assert.equal((await checkRateLimit(store, rule, "a", clock)).allowed, true);
  });

  it("defines positive limits for every protected action", () => {
    for (const limit of Object.values(RATE_LIMITS)) {
      assert.ok(limit.limit > 0 && limit.windowSeconds > 0, limit.name);
    }
  });
});
