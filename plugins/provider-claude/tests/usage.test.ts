import assert from "node:assert/strict";
import fs from "node:fs";
import { normalizeClaudeUsage, parseFetchedClaudeUsage, serializeNormalizedClaudeUsage } from "../src/usage";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/usage-limits.json", import.meta.url), "utf8"));
const raw = serializeNormalizedClaudeUsage(fixture)!;
const parsed = parseFetchedClaudeUsage(raw, 1) as Record<string, unknown>;
const expected = normalizeClaudeUsage(fixture)!;
assert.deepEqual(JSON.parse(raw), JSON.parse(fs.readFileSync(new URL("./fixtures/usage-normalized.json", import.meta.url), "utf8")));
assert.deepEqual(JSON.parse(JSON.stringify(parsed.usage_details)), expected.usage_details);
assert.equal(parsed.session_pct, 17);
assert.equal(parsed.weekly_pct, 60);
assert.equal(expected.usage_details.limits[2].label, "Weekly · Fable");
assert.equal(expected.usage_details.limits[2].critical, true);
assert.equal(expected.usage_details.limits[2].is_active, true);
assert.equal(expected.usage_details.dollar_credits[0].remaining_dollars, 250);
assert.equal(expected.usage_details.dollar_credits[0].resets_at, Date.parse("2026-11-05T00:00:00Z"));
assert.equal(expected.usage_details.extra_usage?.enabled, false);
const { opaque_allowance_29, ...withoutCredit } = fixture;
assert.equal(normalizeClaudeUsage({ ...withoutCredit, wholly_unknown_key: opaque_allowance_29 })!.usage_details.dollar_credits.length, 1);
for (const value of [null, undefined, {}, { limit_dollars: 0, remaining_dollars: 250 }, { limit_dollars: 250, remaining_dollars: null }]) {
  const details = normalizeClaudeUsage({ ...withoutCredit, unknown: value, extra_usage: null })!.usage_details;
  assert.deepEqual(details.dollar_credits, []);
  assert.equal(details.extra_usage, null);
}
const spendLimited = normalizeClaudeUsage({
  ...fixture,
  extra_usage: { ...fixture.extra_usage, is_enabled: true, user_disabled: false, spend_limit_reached: true },
})!;
assert.equal(spendLimited.usage_details.extra_usage?.enabled, true);
assert.equal(spendLimited.usage_details.extra_usage?.spend_limit_reached, true);
const creditsOnEmpty = JSON.parse(fs.readFileSync(new URL("./fixtures/usage-credits-on-empty.json", import.meta.url), "utf8"));
assert.deepEqual(normalizeClaudeUsage(creditsOnEmpty)!.usage_details.extra_usage, {
  enabled: true, effective_enabled: false, disabled_reason: "out_of_credits", decimal_places: 2,
  spend_limit_reached: false, used: 0, limit: 10000, currency: "USD", settings_url: "https://claude.ai/settings/usage",
});
assert.equal(
  normalizeClaudeUsage({ ...creditsOnEmpty, extra_usage: { ...creditsOnEmpty.extra_usage, user_disabled: true } })!.usage_details.extra_usage?.enabled,
  false,
);
assert.equal(
  normalizeClaudeUsage({ ...creditsOnEmpty, extra_usage: { ...creditsOnEmpty.extra_usage, user_disabled: false, disabled_reason: "account_review_pending" } })!.usage_details.extra_usage?.disabled_reason,
  "account_review_pending",
);
assert.equal(normalizeClaudeUsage(null), null);
assert.equal(normalizeClaudeUsage({ limits: null, extra_usage: null }), null);
console.log("Claude usage fixtures: passed");
