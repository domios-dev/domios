import { describe, expect, it } from "vitest";
import type { ProviderCliStatus } from "./providerCli";
import { applyProviderRunStates, providerRowId, providerUpdateRows, unavailableProviderUpdateRow } from "./providerUpdateRows";

const status = (value: object) => value as ProviderCliStatus;

describe("provider update rows", () => {
  it("keeps profile rows quiet with only from -> to and never offers a pin-changing action", () => {
    const rows = providerUpdateRows("acp", "ACP", status({
      launch_profiles: [
        { id: "grok-build", installed: true, package_version: "1.0.93", latest_package_version: "1.0.94" },
        { id: "antigravity", installed: true, package_version: null, latest_package_version: null },
        { id: "missing", installed: false },
      ],
    }));
    expect(rows.map(row => [row.target.provider, row.target.profile, row.currentVersion, row.targetVersion, row.state, row.canApply, row.lastKnown])).toEqual([
      ["acp", "grok-build", "1.0.93", "1.0.94", "last_known", false, undefined],
      ["acp", "antigravity", "Unknown", null, "last_known", false, undefined],
    ]);
    expect(rows[0].id).not.toBe(rows[1].id);
  });

  it("enables actionable CLI offers with an updater and keeps quiet rows free of commentary", () => {
    const base = { installed: true, required: true, detected_version: "1.0.70", updater: "grok update" };
    const [offer] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_check_answered: true, update_action_supported: true,
    }));
    expect([offer.target.provider, offer.target.profile, offer.currentVersion, offer.targetVersion, offer.state, offer.canApply, offer.lastKnown])
      .toEqual(["grok", null, "1.0.70", "1.0.105", "available", true, undefined]);

    const [noUpdater] = providerUpdateRows("grok", "Grok", status({
      ...base, updater: null, latest_version: "1.0.105", update_check_answered: true, update_action_supported: false,
    }));
    expect([noUpdater.targetVersion, noUpdater.state, noUpdater.canApply, noUpdater.lastKnown])
      .toEqual(["1.0.105", "last_known", false, undefined]);

    const [unanswered] = providerUpdateRows("aider", "Aider", status({
      installed: true, required: true, detected_version: "0.86.2", latest_version: null, update_check_answered: false, updater: "aider-update",
    }));
    expect([unanswered.currentVersion, unanswered.targetVersion, unanswered.state, unanswered.canApply, unanswered.lastKnown])
      .toEqual(["0.86.2", null, "last_known", false, undefined]);

    const unavailable = unavailableProviderUpdateRow("broken", "Broken");
    expect([unavailable.currentVersion, unavailable.targetVersion, unavailable.canApply, unavailable.lastKnown])
      .toEqual(["Unknown", null, false, undefined]);
  });

  it("surfaces real running, completed, and failed update_job states", () => {
    const base = { installed: true, required: true, detected_version: "1.0.70", updater: "grok update", update_check_answered: true, update_action_supported: true };

    const [running] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_job: { tab_id: "t1", state: "running", summary: "Updating CLI…" },
    }));
    expect([running.state, running.canApply, running.lastKnown]).toEqual(["active", false, undefined]);

    const [failed] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_job: { tab_id: "t1", state: "failed", summary: "grok CLI update: exit code 1" },
    }));
    expect([failed.state, failed.canApply, failed.failureReason]).toEqual(["failed", true, "grok CLI update: exit code 1"]);

    const [succeeded] = providerUpdateRows("grok", "Grok", status({
      ...base, detected_version: "1.0.105", latest_version: null, update_job: { tab_id: "t1", state: "succeeded", summary: "grok CLI updated to 1.0.105" },
    }));
    expect([succeeded.state, succeeded.currentVersion, succeeded.targetVersion, succeeded.canApply]).toEqual(["completed", "1.0.105", null, false]);
  });

  it("retains completed provider runs with their new version after discovery clears the offer", () => {
    const id = providerRowId("grok");
    const completed = applyProviderRunStates([], {
      grok: { id, provider: "grok", name: "Grok CLI", state: "completed", fromVersion: "1.0.70", newVersion: "1.0.105" },
    });
    expect(completed).toHaveLength(1);
    expect([completed[0].currentVersion, completed[0].targetVersion, completed[0].state, completed[0].canApply])
      .toEqual(["1.0.70", "1.0.105", "completed", false]);
  });
});
