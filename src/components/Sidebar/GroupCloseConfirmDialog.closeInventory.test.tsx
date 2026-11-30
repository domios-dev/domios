import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { GroupCloseConfirmDialog } from "./GroupCloseConfirmDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Team close confirmation inventory", () => {
  it("lists Team members, Jobs, and Lanes while suppressing empty groups", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <GroupCloseConfirmDialog
            mode="team"
            orchestratorTitle="API Team"
            members={[{ tabId: "worker-1", title: "API Worker", role: "Worker", roleProfile: null }]}
            crons={["Daily check"]}
            lanes={["API plan: Add route"]}
            onConfirm={() => {}}
            onCancel={() => {}}
          />,
        );
      });
      const dialog = document.body.querySelector<HTMLElement>('[data-testid="group-close-confirm"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.querySelector('[data-testid="close-group-agents"]')?.getAttribute("data-count")).toBe("1");
      expect(dialog?.querySelector('[data-testid="close-group-jobs"]')?.getAttribute("data-count")).toBe("1");
      expect(dialog?.querySelector('[data-testid="close-group-lanes"]')?.getAttribute("data-count")).toBe("1");
      expect(dialog?.querySelector('[data-testid="close-group-blueprints"]')).toBeNull();
      const workerRow = dialog?.querySelector('[data-kind="Worker"]');
      expect(workerRow?.textContent).toContain("API Worker");
      expect(workerRow?.textContent).not.toContain("(Worker)");
      expect(dialog?.textContent).toContain("Daily check");
      expect(dialog?.textContent).toContain("API plan: Add route");
      expect(dialog?.textContent).toContain("Clean lanes are removed. Lanes with unmerged work are kept.");
      expect(dialog?.textContent).not.toContain("Running Blueprints (0)");
      expect(dialog?.textContent).not.toContain("Crons (");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
