import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { WorkspaceCloseConfirmDialog } from "./WorkspaceCloseConfirmDialog";
import type { TeamCloseResource } from "./teamCloseResources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const team: TeamCloseResource = {
  id: "team-1",
  name: "API Team",
  members: [{ tabId: "worker-1", title: "API Worker", role: "Worker", roleProfile: null }],
  crons: ["Daily check"],
  blueprints: ["Daily deploy"],
  lanes: ["API plan: Add route"],
};

describe("workspace close confirmation", () => {
  it("confirms returning a guest without listing it among agents that stop", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let confirmed = false;
    try {
      await act(async () => root.render(<WorkspaceCloseConfirmDialog workspaceName="Side"
        tabCount={0} agentTitles={[]} teams={[]} guests={[{ name: "Home Team", count: 1 }]}
        onConfirm={() => { confirmed = true; }} onCancel={() => {}} />));
      expect(document.body.textContent).toContain("1 agent moves back to Home Team.");
      expect(document.body.textContent).not.toContain("running agents stop");
      const confirm = [...document.body.querySelectorAll("button")].find(button => button.textContent === "Close workspace");
      expect(confirm).toBeDefined();
      await act(async () => confirm!.click());
      expect(confirmed).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  it("lists warnings, Team group summary, members, jobs, blueprints, and lanes while suppressing empty groups", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <WorkspaceCloseConfirmDialog
            workspaceName="Project"
            tabCount={4}
            agentTitles={[]}
            blueprints={["Tab owned pipeline"]}
            teams={[team]}
            warnings={["A remote Team member remains on Neighbor.", "A dirty lane will be retained."]}
            onConfirm={() => {}}
            onCancel={() => {}}
          />,
        );
      });
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Close Project"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain("Close Project?");
      expect(dialog?.textContent).toContain("Its 4 tabs close and running agents stop.");
      const warnings = dialog?.querySelector('[aria-label="Workspace close warnings"]');
      expect(warnings?.textContent).toContain("A remote Team member remains on Neighbor.");
      expect(warnings?.textContent).toContain("A dirty lane will be retained.");
      const teamGroup = dialog?.querySelector('[data-testid="close-group-team-team-1"]');
      expect(teamGroup?.getAttribute("data-count")).toBe("4");
      expect(teamGroup?.textContent).toContain("API Team");
      expect(teamGroup?.textContent).toContain("1 agent · 1 job · 1 Blueprint · 1 lane");
      expect(teamGroup?.querySelector('[data-kind="Worker"]')?.textContent).toContain("API Worker");
      expect(teamGroup?.textContent).not.toContain("(Worker)");
      expect(teamGroup?.textContent).toContain("Daily check");
      expect(teamGroup?.textContent).toContain("Daily deploy");
      expect(teamGroup?.textContent).toContain("API plan: Add route");
      expect(teamGroup?.textContent).toContain("Clean lanes are removed. Lanes with unmerged work are kept.");
      expect(dialog?.querySelector('[data-testid="close-group-blueprints"]')?.textContent).toContain("Tab owned pipeline");
      expect(dialog?.querySelector('[data-testid="close-group-other-agents"]')).toBeNull();
      expect(dialog?.querySelector('[data-testid="close-group-jobs"]')).toBeNull();
      expect(dialog?.textContent).not.toContain("Other agent tabs (0)");
      expect(dialog?.textContent).not.toContain("Crons (0)");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("names both the workspace and machine for a remote close and omits empty body", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <WorkspaceCloseConfirmDialog
            workspaceName="Project"
            machineName="Desk · 1234abcd"
            tabCount={2}
            agentTitles={[]}
            teams={[]}
            onConfirm={() => {}}
            onCancel={() => {}}
          />,
        );
      });
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Close Project on Desk · 1234abcd"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain("Close Project?");
      expect(dialog?.textContent).toContain("Workspace");
      expect(dialog?.textContent).toContain("Desk · 1234abcd");
      expect(dialog?.textContent).toContain("Its 2 tabs close.");
      expect(dialog?.querySelector('[data-testid="close-confirm-body"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders a single headerless group for a simple one-agent workspace", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <WorkspaceCloseConfirmDialog
            workspaceName="Solo"
            agentTitles={["Claude"]}
            teams={[]}
            onConfirm={() => {}}
            onCancel={() => {}}
          />,
        );
      });
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
      const group = dialog?.querySelector('[data-testid="close-group-other-agents"]');
      expect(group?.getAttribute("data-count")).toBe("1");
      expect(group?.textContent).toContain("Claude");
      expect(group?.textContent).not.toContain("Other agents");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
