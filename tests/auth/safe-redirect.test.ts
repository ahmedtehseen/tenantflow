import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeRedirectPath, safeRedirectUrl } from "#auth/safe-redirect";

// Security review M1: `next` must never send a user to another origin.
describe("safeRedirectPath", () => {
  it("keeps ordinary same-origin paths, queries and fragments", () => {
    assert.equal(safeRedirectPath("/org/acme"), "/org/acme");
    assert.equal(
      safeRedirectPath("/invite/abc_DEF-123?x=1#top"),
      "/invite/abc_DEF-123?x=1#top",
    );
    assert.equal(safeRedirectPath("/a/../b"), "/b");
  });

  it("falls back for missing or relative values", () => {
    assert.equal(safeRedirectPath(null), "/");
    assert.equal(safeRedirectPath(undefined), "/");
    assert.equal(safeRedirectPath(""), "/");
    assert.equal(safeRedirectPath("org/acme"), "/");
    assert.equal(safeRedirectPath("https://evil.example/"), "/");
    assert.equal(safeRedirectPath("javascript:alert(1)"), "/");
    assert.equal(safeRedirectPath("/x", "/home"), "/x");
    assert.equal(safeRedirectPath(null, "/home"), "/home");
  });

  it("rejects protocol-relative tricks from the review", () => {
    const hostile = [
      "//evil.example",
      "/\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "/%5Cevil.example".replace("%5C", "\\"),
      "/\u0000/evil.example",
      "/\u007f/evil.example",
      "\\/evil.example",
    ];
    for (const value of hostile) {
      assert.equal(safeRedirectPath(value), "/", JSON.stringify(value));
    }
  });

  it("never resolves off-origin", () => {
    const origin = "https://tenantflow.example";
    for (const value of [
      "/\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "//evil.example",
      "/ok",
    ]) {
      assert.equal(safeRedirectUrl(value, origin).origin, origin);
    }
    assert.equal(
      safeRedirectUrl("/org/acme?tab=1", origin).toString(),
      "https://tenantflow.example/org/acme?tab=1",
    );
  });
});
