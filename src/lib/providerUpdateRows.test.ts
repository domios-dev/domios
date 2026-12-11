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
    expect(rows.map(row => [row.target.provider, row.target.profile, row.currentVersion, row.targetVersion, row.state, row.canApply])).toEqual([
      ["acp", "grok-build", "1.0.93", "1.0.94", "last_known", false],
      ["acp", "antigravity", "Unknown", null, "last_known", false],
    ]);
    expect(rows[0].id).not.toBe(rows[1].id);
  });

  it("enables actionable CLI offers only when updater and compatibility support it", () => {
    const base = { installed: true, required: true, detected_version: "1.0.70", updater: "grok update" };
    const [offer] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_check_answered: true, update_action_supported: true,
    }));
    expect([offer.target.provider, offer.target.profile, offer.currentVersion, offer.targetVersion, offer.state, offer.canApply])
      .toEqual(["grok", null, "1.0.70", "1.0.105", "available", true]);

    const [blocked] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_check_answered: true, update_action_supported: false,
    }));
    expect([blocked.targetVersion, blocked.state, blocked.canApply]).toEqual(["1.0.105", "last_known", false]);

    const [noUpdater] = providerUpdateRows("grok", "Grok", status({
      ...base, updater: null, latest_version: "1.0.105", update_check_answered: true, update_action_supported: false,
    }));
    expect([noUpdater.targetVersion, noUpdater.state, noUpdater.canApply]).toEqual(["1.0.105", "last_known", false]);

    const [unanswered] = providerUpdateRows("aider", "Aider", status({
      installed: true, required: true, detected_version: "0.86.2", latest_version: null, update_check_answered: false, updater: "aider-update", update_action_supported: false,
    }));
    expect([unanswered.currentVersion, unanswered.targetVersion, unanswered.state, unanswered.canApply])
      .toEqual(["0.86.2", null, "last_known", false]);

    const [manualUnanswered] = providerUpdateRows("opencode", "OpenCode", status({
      installed: true, required: true, detected_version: "2.3.0", latest_version: null, update_check_answered: false, updater: "opencode upgrade", update_action_supported: true,
    }));
    expect([manualUnanswered.currentVersion, manualUnanswered.targetVersion, manualUnanswered.state, manualUnanswered.canApply])
      .toEqual(["2.3.0", null, "last_known", true]);

    const unavailable = unavailableProviderUpdateRow("broken", "Broken");
    expect([unavailable.currentVersion, unavailable.targetVersion, unavailable.canApply]).toEqual(["Unknown", null, false]);
  });

  it("surfaces active and current failed jobs while ignoring stale daemon jobs after manual or finished updates", () => {
    const base = { installed: true, required: true, detected_version: "1.0.70", updater: "grok update", update_check_answered: true, update_action_supported: true };

    const [running] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_job: { tab_id: "t1", state: "running", summary: "Updating CLI…" },
    }));
    expect([running.state, running.canApply]).toEqual(["active", false]);

    const [failed] = providerUpdateRows("grok", "Grok", status({
      ...base, latest_version: "1.0.105", update_job: { tab_id: "t1", state: "failed", summary: "grok CLI update: exit code 1" },
    }));
    expect([failed.state, failed.canApply, failed.failureReason]).toEqual(["failed", true, "grok CLI update: exit code 1"]);

    expect(providerUpdateRows("grok", "Grok", status({
      ...base, detected_version: "1.0.105", latest_version: null, update_job: { tab_id: "t1", state: "failed", summary: "old failure" },
    }))).toEqual([]);

    expect(providerUpdateRows("grok", "Grok", status({
      ...base, detected_version: "1.0.105", latest_version: null, update_job: { tab_id: "t1", state: "succeeded", summary: "grok CLI updated to 1.0.105" },
    }))).toEqual([]);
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
