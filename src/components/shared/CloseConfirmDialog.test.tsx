import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../Extensions/ConfirmDialog";
import { BlueprintOwnerCloseDialog } from "../Sidebar/BlueprintOwnerCloseDialog";
import { GroupCloseConfirmDialog } from "../Sidebar/GroupCloseConfirmDialog";
import { WorkspaceCloseConfirmDialog } from "../Sidebar/WorkspaceCloseConfirmDialog";
import { workspaceCloseNeedsConfirm } from "./closeConfirmModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ host: HTMLDivElement; root: Root }> = [];

async function renderDialog(ui: ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ host, root });
  await act(async () => {
    root.render(ui);
  });
  return { host, root };
}

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => entry.root.unmount());
    entry.host.remove();
  }
});

describe("CloseConfirmDialog contract", () => {
  it("never renders empty group headings or zero counts", async () => {
    await renderDialog(
      <GroupCloseConfirmDialog
        mode="team"
        orchestratorTitle="Alpha"
        members={[{ tabId: "t1", title: "Lead", role: "Orchestrator", roleProfile: "orchestrator" }]}
        crons={[]}
        blueprints={[]}
        lanes={[]}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Crons (0)");
    expect(text).not.toContain("Lanes (0)");
    expect(text).not.toContain("Other agent tabs (0)");
    expect(text).not.toContain("Running Blueprints (0)");
    expect(document.body.querySelector('[data-testid="close-group-jobs"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="close-group-blueprints"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="close-group-lanes"]')).toBeNull();
  });

  it("lands default focus on Cancel even when body contains interactive buttons", async () => {
    const members = Array.from({ length: 7 }, (_, index) => ({
      tabId: `w-${index}`,
      title: `Worker ${index + 1}`,
      role: "Worker",
      roleProfile: "worker",
    }));
    await renderDialog(
      <GroupCloseConfirmDialog
        mode="team"
        orchestratorTitle="Large Team"
        members={members}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    const cancel = buttons.find((button) => button.textContent?.trim() === "Cancel");
    expect(cancel).toBeDefined();
    expect(document.activeElement).toBe(cancel);
  });

  it("calls onCancel when Escape is pressed", async () => {
    const onCancel = vi.fn();
    await renderDialog(
      <WorkspaceCloseConfirmDialog
        workspaceName="Core"
        agentTitles={["Worker"]}
        teams={[]}
        onConfirm={() => {}}
        onCancel={onCancel}
      />,
    );
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders Retry in body and keeps Close Team disabled in footer on error", async () => {
    const onRetry = vi.fn();
    await renderDialog(
      <GroupCloseConfirmDialog
        mode="team"
        orchestratorTitle="Ops"
        members={[{ tabId: "m1", title: "Planner", role: "Manager", roleProfile: "planner" }]}
        error="timeout reading preview"
        onRetry={onRetry}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const footer = dialog.querySelector<HTMLElement>(".ct-close-dialog__footer")!;
    const body = dialog.querySelector<HTMLElement>('[data-testid="close-confirm-body"]')!;
    const confirm = footer.querySelector<HTMLButtonElement>('[data-testid="group-close-confirm-button"]');
    expect(confirm).not.toBeNull();
    expect(confirm?.textContent?.trim()).toBe("Close Team");
    expect(confirm?.disabled).toBe(true);
    const footerRetry = [...footer.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Retry");
    expect(footerRetry).toBeUndefined();
    const bodyRetry = [...body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Retry");
    expect(bodyRetry).toBeDefined();
    expect(body.textContent).toContain("Couldn't check this Team's jobs and lanes.");
    const details = body.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(false);
    expect(details?.textContent).toContain("timeout reading preview");
    await act(async () => bodyRetry?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("caps only agent rows at 5 while showing all Jobs, Blueprints, and Lanes immediately", async () => {
    const members = Array.from({ length: 7 }, (_, index) => ({
      tabId: `w-${index}`,
      title: `Agent ${index + 1}`,
      role: "Worker",
      roleProfile: "worker",
    }));
    await renderDialog(
      <WorkspaceCloseConfirmDialog
        workspaceName="Platform"
        agentTitles={[]}
        teams={[
          {
            id: "fleet",
            name: "Fleet",
            members,
            crons: ["Nightly audit", "Hourly sync"],
            blueprints: ["Release graph"],
            lanes: ["lane/api", "lane/ui"],
          },
        ]}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const group = document.body.querySelector<HTMLElement>('[data-testid="close-group-team-fleet"]')!;
    expect(group.textContent).toContain("7 agents · 2 jobs · 1 Blueprint · 2 lanes");
    expect(group.querySelectorAll('[data-kind="Worker"]')).toHaveLength(5);
    expect(group.querySelectorAll('[data-kind="Job"]')).toHaveLength(2);
    expect(group.querySelectorAll('[data-kind="Blueprint"]')).toHaveLength(1);
    expect(group.querySelectorAll('[data-kind="Lane"]')).toHaveLength(2);
    expect(group.textContent).toContain("Nightly audit");
    expect(group.textContent).toContain("Hourly sync");
    expect(group.textContent).toContain("Release graph");
    expect(group.textContent).toContain("lane/api");
    expect(group.textContent).toContain("lane/ui");

    const more = [...group.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "+ 2 more",
    );
    expect(more).toBeDefined();
    const cancel = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (button) => button.textContent?.trim() === "Cancel",
    );
    await act(async () => more?.click());
    expect(group.querySelectorAll('[data-kind="Worker"]')).toHaveLength(7);
    expect(group.querySelectorAll('[data-kind="Job"]')).toHaveLength(2);
    expect(group.querySelectorAll('[data-kind="Blueprint"]')).toHaveLength(1);
    expect(group.querySelectorAll('[data-kind="Lane"]')).toHaveLength(2);
    expect(group.textContent).not.toContain("+ 2 more");
    expect(document.activeElement).not.toBe(cancel);
  });

  it("omits redundant right-hand kind labels in pure Jobs, Blueprints, and Lanes groups", async () => {
    await renderDialog(
      <GroupCloseConfirmDialog
        mode="team"
        orchestratorTitle="Ops"
        members={[{ tabId: "w1", title: "Worker One", role: "Worker", roleProfile: null }]}
        crons={["Daily sync"]}
        blueprints={["Deploy flow"]}
        lanes={["lane/fix"]}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const jobsGroup = document.body.querySelector<HTMLElement>('[data-testid="close-group-jobs"]')!;
    const blueprintsGroup = document.body.querySelector<HTMLElement>('[data-testid="close-group-blueprints"]')!;
    const lanesGroup = document.body.querySelector<HTMLElement>('[data-testid="close-group-lanes"]')!;
    expect(jobsGroup.querySelector('[data-kind="Job"]')?.textContent).toBe("Daily sync");
    expect(blueprintsGroup.querySelector('[data-kind="Blueprint"]')?.textContent).toBe("Deploy flow");
    expect(lanesGroup.querySelector('[data-kind="Lane"]')?.textContent).toBe("lane/fix");
  });

  it("renders BlueprintOwnerCloseDialog without Tab prefix or stray separator for both Tab Elgar and Tab · Elgar", async () => {
    for (const owner of ["Tab Elgar", "Tab · Elgar"]) {
      await renderDialog(
        <BlueprintOwnerCloseDialog
          owner={owner}
          machineName="Desk"
          blueprints={["Nightly sync"]}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      );
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
      const heading = dialog.querySelector("h2")!;
      expect(heading.textContent).toBe("Close Elgar?");
      expect(dialog.textContent).not.toContain("Close Tab");
      expect(dialog.textContent).not.toContain("Close ·");
      expect(dialog.textContent).toContain("Tab");
      expect(dialog.textContent).toContain("Desk");
      expect(dialog.textContent).toContain("Its running Blueprint stops.");
      expect(dialog.querySelector('[data-kind="Blueprint"]')?.textContent).toBe("Nightly sync");
      const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")];
      expect(buttons.some((button) => button.textContent?.trim() === "Close tab")).toBe(true);
      const entry = mounted.pop()!;
      await act(async () => entry.root.unmount());
      entry.host.remove();
    }
  });

  it("renders harness icon on the Orchestrator row in group mode when orchestratorAgentType is provided", async () => {
    await renderDialog(
      <GroupCloseConfirmDialog
        mode="group"
        orchestratorTitle="Elgar"
        orchestratorAgentType="claude"
        members={[{ tabId: "w1", title: "Rose", role: "Worker", roleProfile: "worker", agentType: "codex" }]}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const orchRow = document.body.querySelector<HTMLElement>('[data-kind="Orchestrator"]')!;
    expect(orchRow.textContent).toContain("Elgar");
    expect(orchRow.querySelector(".agent-icon")).not.toBeNull();
  });

  it("renders harness icon for standalone agents when agentType is provided", async () => {
    await renderDialog(
      <WorkspaceCloseConfirmDialog
        workspaceName="Dev"
        agentTitles={["Rose"]}
        agents={[{ title: "Rose", agentType: "claude" }]}
        teams={[]}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const group = document.body.querySelector<HTMLElement>('[data-testid="close-group-other-agents"]')!;
    expect(group.querySelector(".agent-icon")).not.toBeNull();
  });

  it("renders Extensions ConfirmDialog on FormDialog with semantic button variants and preserved testids", async () => {
    const onCancel = vi.fn();
    await renderDialog(
      <ConfirmDialog
        title="Delete extension?"
        message="This removes its local data."
        confirmLabel="Delete"
        destructive
        testId="ext-delete"
        onConfirm={() => {}}
        onCancel={onCancel}
      />,
    );
    const dialog = document.body.querySelector<HTMLElement>('[data-testid="ext-delete"]')!;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.querySelector('[data-testid="ext-delete-message"]')?.textContent).toBe("This removes its local data.");
    const cancel = dialog.querySelector<HTMLButtonElement>('[data-testid="ext-delete-cancel"]')!;
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid="ext-delete-confirm"]')!;
    expect(cancel.className).toContain("ct-btn-outline");
    expect(confirm.className).toContain("ct-btn-danger-solid");
    expect(document.activeElement).toBe(cancel);
  });

  it("uses filled primary confirm variant for non-destructive ConfirmDialog", async () => {
    await renderDialog(
      <ConfirmDialog
        title="Switch harness?"
        message="The agent restarts."
        confirmLabel="Switch"
        testId="switch-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="switch-confirm-confirm"]')!;
    expect(confirm.className).toContain("ct-btn-primary");
  });

  it("contains zero hardcoded hex colors or text-white across all close/confirm dialog sources", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      path.resolve(dir, "CloseConfirmDialog.tsx"),
      path.resolve(dir, "closeConfirmDialog.css"),
      path.resolve(dir, "../Sidebar/WorkspaceCloseConfirmDialog.tsx"),
      path.resolve(dir, "../Sidebar/GroupCloseConfirmDialog.tsx"),
      path.resolve(dir, "../Sidebar/BlueprintOwnerCloseDialog.tsx"),
      path.resolve(dir, "../Extensions/ConfirmDialog.tsx"),
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, `${path.basename(file)} must not contain text-white`).not.toMatch(/\btext-white\b/);
      expect(source, `${path.basename(file)} must not contain hardcoded hex colors`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });
});

describe("workspaceCloseNeedsConfirm", () => {
  it("returns false when every resource dimension is empty", () => {
    expect(workspaceCloseNeedsConfirm({ agentTitles: [], teams: [] })).toBe(false);
    expect(
      workspaceCloseNeedsConfirm({
        agentTitles: [],
        teams: [],
        crons: [],
        blueprints: [],
        warnings: [],
        remoteMemberCount: 0,
      }),
    ).toBe(false);
  });

  it("returns true when any single resource dimension is non-empty", () => {
    const empty = {
      agentTitles: [] as string[],
      teams: [] as unknown[],
      crons: [] as string[],
      blueprints: [] as string[],
      warnings: [] as string[],
      remoteMemberCount: 0,
    };
    expect(workspaceCloseNeedsConfirm({ ...empty, agentTitles: ["Worker"] })).toBe(true);
    expect(workspaceCloseNeedsConfirm({ ...empty, teams: [{ id: "t1" }] })).toBe(true);
    expect(workspaceCloseNeedsConfirm({ ...empty, crons: ["Nightly sync"] })).toBe(true);
    expect(workspaceCloseNeedsConfirm({ ...empty, blueprints: ["Deploy flow"] })).toBe(true);
    expect(workspaceCloseNeedsConfirm({ ...empty, warnings: ["Dirty lane"] })).toBe(true);
    expect(workspaceCloseNeedsConfirm({ ...empty, remoteMemberCount: 1 })).toBe(true);
  });
});
