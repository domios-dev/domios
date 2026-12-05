import { describe, expect, it } from "vitest";
import type { ProviderCliStatus } from "./providerCli";
import { providerUpdateRows } from "./providerUpdateRows";

const status = (value: object) => value as ProviderCliStatus;
describe("provider update rows", () => {
  it("keeps profile identities distinct and never offers a pin-changing action", () => {
    const rows = providerUpdateRows("acp", "ACP", status({ launch_profiles: [
      { id: "grok-build", installed: true, package_version: "1.0.93", latest_package_version: "1.0.94" },
      { id: "antigravity", installed: true, package_version: null, latest_package_version: null },
      { id: "missing", installed: false },
    ] }));
    expect(rows.map(row => [row.target.provider, row.target.profile, row.targetVersion, row.canApply, row.lastKnown])).toEqual([
      ["acp", "grok-build", "1.0.94", false, "Pinned package update available; changing the pin requires a separate supported operation."],
      ["acp", "antigravity", null, false, "Update availability unknown"],
    ]);
    expect(rows[0].id).not.toBe(rows[1].id);
  });
  it("routes an executable offer to its provider and keeps unanswered checks unknown", () => {
    const base = { installed: true, required: true, detected_version: "1.0.0", updater: "owned updater" };
    const [offer] = providerUpdateRows("fixture", "Fixture", status({ ...base, latest_version: "2.0.0", update_check_answered: true, update_action_supported: true }));
    expect([offer.target.provider, offer.target.profile, offer.canApply]).toEqual(["fixture", null, true]);
    const [running] = providerUpdateRows("fixture", "Fixture", status({ ...base, latest_version: "2.0.0", update_check_answered: true, update_action_supported: true, update_job: { state: "running", summary: "Updating" } }));
    expect([running.state, running.canApply]).toEqual(["active", false]);
    expect(providerUpdateRows("fixture", "Fixture", status({ ...base, latest_version: null, update_check_answered: false }))[0].lastKnown).toBe("Update availability unknown");
  });
});
