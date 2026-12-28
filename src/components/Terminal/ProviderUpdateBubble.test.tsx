import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderUpdateBubble, ProviderUpdateNotice } from "./ProviderUpdateBubble";
import { providerUpdateOffers, resetProviderUpdateNoticeStoreForTest } from "../../lib/providerUpdateNoticeStore";
import { DEFAULT_LOCALE, setLocaleRuntime, type LocaleDictionary } from "../../i18n";
import { RecoveryScope } from "./recovery/RecoveryScope";

const ruDict = JSON.parse(readFileSync(path.resolve(__dirname, "../../i18n/locales/ru.json"), "utf8")) as LocaleDictionary;

const mocked = vi.hoisted(() => {
  const makeStatus = () => ({
    required: true,
    installed: true,
    detected_version: "1.2.2",
    latest_version: "1.2.3" as string | null,
    updater: "opaque --update",
    display_name: "fixture",
    update_job: null as { tab_id: string; state: "running" | "succeeded" | "failed"; summary: string } | null,
  });
  return {
    makeStatus,
    status: makeStatus() as ReturnType<typeof makeStatus> | null,
    refresh: vi.fn(async () => undefined),
    useProviderCliStatus: vi.fn(),
    launchProviderUpdate: vi.fn(async (..._args: unknown[]) => ({ tab_id: "cli-tab", launch_state: "command_dispatched" })),
  };
});

vi.mock("../../hooks/useProviderCliStatus", () => ({
  useProviderCliStatus: (...args: unknown[]) => {
    mocked.useProviderCliStatus(...args);
    return {
      status: mocked.status,
      refresh: mocked.refresh,
    };
  },
}));
vi.mock("../../lib/providerUpdate", () => ({
  launchProviderUpdate: mocked.launchProviderUpdate,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
afterEach(async () => {
  await act(async () => root.render(null));
  resetProviderUpdateNoticeStoreForTest();
  setLocaleRuntime(DEFAULT_LOCALE, null);
  mocked.status = mocked.makeStatus();
  mocked.refresh.mockClear();
  mocked.useProviderCliStatus.mockClear();
  mocked.launchProviderUpdate.mockReset().mockResolvedValue({ tab_id: "cli-tab", launch_state: "command_dispatched" });
});

it("offers update and dismissal and displays the model result in the same status", async () => {
  const update = vi.fn(), dismiss = vi.fn();
  const model = { key: "1.2.3", state: "available" as const, message: "opaque offer", canUpdate: true };
  await act(async () => root.render(<ProviderUpdateNotice model={model} onUpdate={update} onDismiss={dismiss} />));
  const buttons = [...host.querySelectorAll("button")];
  const action = buttons.find(button => button.textContent === "Update");
  expect(action).toBeDefined();
  await act(async () => action!.click());
  expect(update).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss provider update"]')!.click());
  expect(dismiss).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<ProviderUpdateNotice model={{ ...model, state: "succeeded", message: "opaque result", canUpdate: false }} onUpdate={update} onDismiss={dismiss} />));
  expect(host.querySelector('[role="status"]')?.textContent).toBe("opaque result");
  expect([...host.querySelectorAll("button")].some(button => button.textContent === "Update")).toBe(false);
});

it("keeps running provider updates in the status popover while preserving the composer", async () => {
  mocked.status!.update_job = { tab_id: "updating", state: "running", summary: "Working" };
  const { ChatComposerSurface } = await import("./ChatComposerSurface");
  await act(async () => root.render(<RecoveryScope><ChatComposerSurface view={{kind:"none"}} providerId="fixture" tabId="parent"><button type="button">Plan fixture</button><textarea aria-label="Draft" /></ChatComposerSurface></RecoveryScope>));
  const composer=host.querySelector('[role="group"][aria-label="Message composer"]')!;
  const editor = composer.querySelector('textarea[aria-label="Draft"]');
  expect(host.querySelector('[aria-label="Provider CLI update"]')).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!.click());
  const notice=document.querySelector('[role="group"][aria-label="Provider CLI update"]')!;
  expect(notice).not.toBeNull();
  expect(composer.contains(notice)).toBe(false);
  expect(composer.querySelector('textarea[aria-label="Draft"]')).toBe(editor);
});

it("omits an update action with an empty notice", async () => {
  await act(async () => root.render(<ProviderUpdateNotice model={{ key: "job", state: "failed", message: "  ", canUpdate: true }} onUpdate={vi.fn()} onDismiss={vi.fn()} />));
  expect(host.childElementCount).toBe(0);
});

it("offers availability through the strip after settlement and preserves dismissal", async () => {
  const { ChatComposerSurface } = await import("./ChatComposerSurface");
  const render = (turnInProgress: boolean) => act(async () => root.render(
    <RecoveryScope><ChatComposerSurface view={{ kind: "none" }} providerId="fixture" turnInProgress={turnInProgress}>
      <textarea aria-label="Draft" />
    </ChatComposerSurface></RecoveryScope>,
  ));
  await render(true);
  expect(providerUpdateOffers()).toHaveLength(0);
  await render(false);
  expect(host.querySelector('[aria-label="Provider CLI update"]')).toBeNull();
  expect(providerUpdateOffers()).toHaveLength(0);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!.click());
  expect(document.querySelector('[aria-label="Provider CLI update"]')?.textContent).toContain("1.2.3");
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss provider update"]')!.click());
  await render(true);
  await render(false);
  expect(providerUpdateOffers()).toHaveLength(0);
  expect(document.querySelector('[aria-label="Provider CLI update"]')).toBeNull();
});

it("status offers keep the exact remote target and failures stay reachable during a turn", async () => {
  const { ChatComposerSurface } = await import("./ChatComposerSurface");
  const render = (turnInProgress: boolean) => act(async () => root.render(
    <RecoveryScope><ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="mesh:blackstar/remote-tab-9" turnInProgress={turnInProgress}>
      <textarea aria-label="Draft" />
    </ChatComposerSurface></RecoveryScope>,
  ));
  await render(false);
  expect(mocked.useProviderCliStatus).toHaveBeenLastCalledWith("fixture", "blackstar");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!.click());
  mocked.launchProviderUpdate.mockRejectedValueOnce(new Error("Remote updater refused"));
  await act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === "Update")!.click());
  expect(mocked.launchProviderUpdate).toHaveBeenCalledExactlyOnceWith("fixture", "remote-tab-9", "blackstar");
  expect(providerUpdateOffers()).toHaveLength(0);
  await render(true);
  expect(document.querySelector('[data-testid="provider-update-failed"]')?.textContent).toContain("Remote updater refused");
});

it("targets the remote peer and its own tab id for a composite mesh tab and surfaces errors", async () => {
  await act(async () => root.render(<ProviderUpdateBubble providerId="fixture" callerTabId="mesh:blackstar/remote-tab-9" />));
  expect(mocked.useProviderCliStatus).toHaveBeenLastCalledWith("fixture", "blackstar");
  const updateButton = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Update")!;
  await act(async () => updateButton().click());
  expect(mocked.launchProviderUpdate).toHaveBeenCalledExactlyOnceWith("fixture", "remote-tab-9", "blackstar");
  expect(mocked.refresh).toHaveBeenCalledTimes(1);

  mocked.launchProviderUpdate.mockRejectedValueOnce(new Error("Remote updater refused"));
  await act(async () => updateButton().click());
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Remote updater refused");

  await act(async () => root.render(<ProviderUpdateBubble providerId="fixture" callerTabId="mesh:other-peer/tab-2" />));
  expect(mocked.useProviderCliStatus).toHaveBeenLastCalledWith("fixture", "other-peer");
  expect(host.querySelector('[role="status"]')?.textContent ?? "").not.toContain("Remote updater refused");
});

it("shows a running update once across chats and hides it everywhere once dismissed", async () => {
  mocked.status!.update_job = { tab_id: "updating", state: "running", summary: "Working" };
  const { ChatComposerSurface } = await import("./ChatComposerSurface");
  const renderPair = (firstActive: boolean, secondActive: boolean) => act(async () => root.render(
    <div>
      <div data-chat="one">
        <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-1" active={firstActive}>
          <textarea aria-label="Draft 1" />
        </ChatComposerSurface>
      </div>
      <div data-chat="two">
        <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-2" active={secondActive}>
          <textarea aria-label="Draft 2" />
        </ChatComposerSurface>
      </div>
    </div>,
  ));
  // First chat inactive, second active -> only the active chat claims the strip.
  await renderPair(false, true);
  expect(host.querySelectorAll('[role="group"][aria-label="Provider CLI update"]')).toHaveLength(1);
  expect(host.querySelector('[data-chat="one"] [role="group"][aria-label="Provider CLI update"]')).toBeNull();
  expect(host.querySelector('[data-chat="two"] [role="group"][aria-label="Provider CLI update"]')).not.toBeNull();

  // Switching focus to the first chat does not duplicate the strip there.
  await renderPair(true, false);
  expect(host.querySelector('[data-chat="one"] [role="group"][aria-label="Provider CLI update"]')).toBeNull();
  expect(host.querySelector('[data-chat="two"] [role="group"][aria-label="Provider CLI update"]')).not.toBeNull();

  // Closing (unmounting) the owning chat lets the remaining active chat take over.
  await act(async () => root.render(
    <div>
      <div data-chat="one">
        <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-1" active>
          <textarea aria-label="Draft 1" />
        </ChatComposerSurface>
      </div>
    </div>,
  ));
  expect(host.querySelector('[data-chat="one"] [role="group"][aria-label="Provider CLI update"]')).not.toBeNull();

  // Dismissing in the owning chat hides it everywhere, even after that chat closes.
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss provider update"]')?.click());
  await renderPair(true, true);
  expect(host.querySelectorAll('[role="group"][aria-label="Provider CLI update"]')).toHaveLength(0);
});

it("hides a failed strip once installed version is current and keeps raw output out of the strip", async () => {
  const { ChatComposerSurface } = await import("./ChatComposerSurface");
  mocked.status = {
    ...mocked.makeStatus(),
    detected_version: "0.179.0",
    latest_version: "0.180.0",
    update_job: {
      tab_id: "cli-u1",
      state: "failed",
      summary: "fixture CLI update: command failed with exit code 1\nError: raw stderr os error 5",
    },
  };
  await act(async () => root.render(
    <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-1" active>
      <textarea aria-label="Draft" />
    </ChatComposerSurface>,
  ));
  const failed = host.querySelector('[data-testid="provider-update-failed"]');
  expect(failed).not.toBeNull();
  expect(failed?.textContent).toContain("Full output is in the update tab.");
  expect(failed?.textContent).not.toContain("os error 5");
  expect(failed?.textContent).not.toContain("exit code 1");

  // Once the installed version is current (backend drops stale failed job & clears latest_version), strip disappears by itself.
  mocked.status = {
    ...mocked.status,
    detected_version: "0.180.0",
    latest_version: null,
    update_job: null,
  };
  await act(async () => root.render(
    <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-1" active>
      <textarea aria-label="Draft" />
    </ChatComposerSurface>,
  ));
  expect(host.querySelector('[data-testid="provider-update-failed"]')).toBeNull();
  expect(host.querySelector('[role="group"][aria-label="Provider CLI update"]')).toBeNull();
});

it("renders a plain non-failure line when a newer version installed despite a skipped background step", async () => {
  const { ChatComposerSurface } = await import("./ChatComposerSurface");
  mocked.status = {
    ...mocked.makeStatus(),
    detected_version: "0.180.0",
    latest_version: null,
    update_job: {
      tab_id: "cli-u2",
      state: "succeeded",
      summary: "fixture CLI updated to 0.180.0; background part was not updated",
    },
  };
  await act(async () => root.render(
    <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-1" active>
      <textarea aria-label="Draft" />
    </ChatComposerSurface>,
  ));
  expect(host.querySelector('[data-testid="provider-update-failed"]')).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("fixture CLI updated to 0.180.0. Background part was not updated.");

  setLocaleRuntime("ru", ruDict);
  await act(async () => root.render(
    <ChatComposerSurface view={{ kind: "none" }} providerId="fixture" tabId="tab-1" active>
      <textarea aria-label="Draft" />
    </ChatComposerSurface>,
  ));
  expect(host.querySelector('[role="status"]')?.textContent).toBe("CLI fixture обновлён до 0.180.0. Фоновая часть не обновилась.");
});
