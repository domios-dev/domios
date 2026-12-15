import assert from "node:assert/strict";
import test from "node:test";
import {
  staleBannerCopy,
  STALE_CAUSE_CAPABILITY_DENIED,
  STALE_CAUSE_PLUGIN_UNAVAILABLE,
  STALE_CAUSE_PROBE_FAILED,
  STALE_CAUSE_UNKNOWN,
} from "./staleBanner";
import { CAPABILITY_DENIED_KIND, PLUGIN_UNAVAILABLE_KIND, SOURCE_UNAVAILABLE_KIND } from "./UsageTable";
import type { UsageSnapshot } from "../../types/usage";

const row = (failure_reason: string | null): UsageSnapshot =>
  ({ failure_reason, parsed_ok: true, provider: "codex" } as unknown as UsageSnapshot);

// The cause code is what makes that state observable; it is asserted by constant so wording stays free to change.
test("a capability-denied probe gives the stale banner its own cause code", () => {
  const copy = staleBannerCopy(row(`${CAPABILITY_DENIED_KIND}: plugin denied readFile`));
  assert.equal(copy.cause, STALE_CAUSE_CAPABILITY_DENIED);
  assert.notEqual(copy.detail, null, "the user is told what to do about it");
});

test("an ordinary probe failure is a distinct cause from a confined plugin", () => {
  const failed = staleBannerCopy(row("FETCH_ERROR: request timed out"));
  assert.equal(failed.cause, STALE_CAUSE_PROBE_FAILED);
  assert.notEqual(
    failed.cause,
    staleBannerCopy(row(`${CAPABILITY_DENIED_KIND}: denied`)).cause,
    "an upstream failure must not read as confinement",
  );
});

test("a provider that cannot be read shows the recorded reason", () => {
  const unloaded = staleBannerCopy(row(`${PLUGIN_UNAVAILABLE_KIND}: parse: opaque: cause`));
  assert.equal(unloaded.cause, STALE_CAUSE_PLUGIN_UNAVAILABLE);
  assert.ok(unloaded.detail?.includes("parse: opaque: cause"));
  assert.ok(staleBannerCopy(row(`${SOURCE_UNAVAILABLE_KIND}: opaque cause`)).detail?.includes("opaque cause"));
});

test("staleness with no recorded failure stays the plain outdated notice", () => {
  const copy = staleBannerCopy(row(null));
  assert.equal(copy.cause, STALE_CAUSE_UNKNOWN);
  assert.equal(copy.detail, null);
});
