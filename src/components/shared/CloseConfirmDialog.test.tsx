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

  it("caps groups at 5 rows and expands remaining rows in place when + N more is clicked", async () => {
    const members = Array.from({ length: 8 }, (_, index) => ({
      tabId: `w-${index}`,
      title: `Agent ${index + 1}`,
      role: "Worker",
      roleProfile: "worker",
    }));
    await renderDialog(
      <GroupCloseConfirmDialog
        mode="team"
        orchestratorTitle="Fleet"
        members={members}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const group = document.body.querySelector<HTMLElement>('[data-testid="close-group-agents"]')!;
    expect(group.querySelectorAll("[data-kind]")).toHaveLength(5);
    const more = [...group.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "+ 3 more",
    );
    expect(more).toBeDefined();
    await act(async () => more?.click());
    expect(group.querySelectorAll("[data-kind]")).toHaveLength(8);
    expect(group.textContent).not.toContain("+ 3 more");
  });

  it("renders BlueprintOwnerCloseDialog without a Tab prefix and uses Close tab confirm label", async () => {
    await renderDialog(
      <BlueprintOwnerCloseDialog
        owner="Tab Dante"
        machineName="Desk"
        blueprints={["Nightly sync"]}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Close Dante?");
    expect(dialog.textContent).not.toContain("Close Tab Dante?");
    expect(dialog.textContent).toContain("Tab");
    expect(dialog.textContent).toContain("Desk");
    expect(dialog.textContent).toContain("Its running Blueprint stops.");
    expect(dialog.textContent).toContain("Nightly sync");
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.some((button) => button.textContent?.trim() === "Close tab")).toBe(true);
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

  it("uses accent confirm variant for non-destructive ConfirmDialog", async () => {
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
    expect(confirm.className).toContain("ct-btn-accent");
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
