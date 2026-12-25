import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, Tab, Workspace } from "../../lib/types";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { webUiSnapshot } from "../MeshPanel/webUiFixture.testdata";
import { MeshPhoneCard } from "./MeshPhoneCard";
import { PairedPhonesList } from "./PairedPhonesList";
import { PhoneDoorContent } from "./PhoneDoorContent";
import { resetPhoneDoorStoreForTest } from "./phoneDoorStore";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openUrl: vi.fn(),
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));

vi.mock("../../lib/bridge", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
  listen: async (event: string, cb: (event: { payload: unknown }) => void) => {
    let set = mocks.listeners.get(event);
    if (!set) {
      set = new Set();
      mocks.listeners.set(event, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  },
}));

vi.mock("../../lib/nativeBridge", () => ({
  nativeBridge: { openUrl: (...args: unknown[]) => mocks.openUrl(...args) },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function emitEvent(name: string, payload: unknown) {
  const set = mocks.listeners.get(name);
  if (!set) return;
  for (const cb of set) cb({ payload });
}

function muxStoreWithGeneral(generalTitle = "Rollo") {
  const workspace = {
    id: "ws-general",
    name: "General",
    tabs: ["tab-general"],
    protected: true,
  } as unknown as Workspace;
  const tab = {
    id: "tab-general",
    title: generalTitle,
    protected: true,
  } as unknown as Tab;
  return createMuxStateStore(
    () => ({ workspaces: [workspace], tabs: { "tab-general": tab } }) as never,
  );
}

describe("PhoneDoor UI states and shared code lifecycle", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    mocks.invoke.mockReset();
    mocks.openUrl.mockReset();
    mocks.listeners.clear();
    resetPhoneDoorStoreForTest();
  });

  afterEach(() => {
    resetPhoneDoorStoreForTest();
    host.remove();
    vi.useRealTimers();
  });

  it("renders ready QR, shares one code across both doors, cancels only when last door closes, and handles phone connected event", async () => {
    vi.useFakeTimers();
    let codeSeq = 0;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mobile_pair_create_code") {
        codeSeq += 1;
        return {
          code_id: `cid-${codeSeq}`,
          code: `code00000000000000000${codeSeq}`,
          expires_in_secs: 300,
          machine_name: "Studio",
          addresses: ["https://studio.tail1234.ts.net"],
        };
      }
      if (cmd === "mobile_pair_cancel_code") return { ok: true, cancelled: true };
      return {};
    });

    const onConnectedComplete = vi.fn();
    const readyServe = { installed: true, active: true, snapshot: webUiSnapshot("ready") };
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <>
            <PhoneDoorContent
              mode="popover"
              meshEnabled
              loading={false}
              network={null}
              serve={readyServe}
              apiPort={7685}
              onConnectedComplete={onConnectedComplete}
            />
            <PhoneDoorContent
              mode="mesh"
              meshEnabled
              loading={false}
              network={null}
              serve={readyServe}
              apiPort={7685}
            />
          </>,
        ),
      );
      expect(
        mocks.invoke.mock.calls.filter(([cmd]) => cmd === "mobile_pair_create_code"),
      ).toHaveLength(1);
      expect(host.querySelectorAll('[data-testid="phone-door-qr-tile"]')).toHaveLength(2);
      expect(host.textContent).toContain("Scan with the Domios app");
      expect(host.textContent).toContain("iPhone");
      expect(host.textContent).toContain("Android");

      await act(async () =>
        root.render(
          <PhoneDoorContent
            mode="mesh"
            meshEnabled
            loading={false}
            network={null}
            serve={readyServe}
            apiPort={7685}
          />,
        ),
      );
      expect(
        mocks.invoke.mock.calls.filter(([cmd]) => cmd === "mobile_pair_cancel_code"),
      ).toHaveLength(0);

      await act(async () => {
        emitEvent("mobile-phone-paired", {
          code_id: "cid-1",
          phone_id: "phone-1",
          device_name: "Samsung A53",
        });
      });
      expect(host.querySelector('[role="status"]')?.textContent).toBe("Samsung A53 is connected");

      await act(async () => {
        vi.advanceTimersByTime(2_100);
      });
      expect(
        mocks.invoke.mock.calls.filter(([cmd]) => cmd === "mobile_pair_create_code"),
      ).toHaveLength(2);

      await act(async () => root.unmount());
      expect(mocks.invoke).toHaveBeenCalledWith("mobile_pair_cancel_code", { codeId: "cid-2" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders store badges per platform and opens store links without warning", async () => {
    mocks.invoke.mockResolvedValue({
      code_id: "cid-1",
      code: "code000000000000000001",
      expires_in_secs: 300,
      machine_name: "Studio",
      addresses: ["https://studio.tail1234.ts.net"],
    });
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <PhoneDoorContent
            mode="popover"
            meshEnabled
            loading={false}
            network={null}
            serve={{ installed: true, active: true, snapshot: webUiSnapshot("ready") }}
            apiPort={7685}
            stores={{ iosUrl: "https://apps.apple.com/app/domios", androidUrl: null }}
          />,
        ),
      );
      expect(host.textContent).toContain("Get the app and scan");
      const iosLink = host.querySelector<HTMLAnchorElement>('a[aria-label="Download on the App Store"]')!;
      expect(iosLink).not.toBeNull();
      expect(host.querySelector('a[aria-label="Get it on Google Play"]')).toBeNull();
      await act(async () => iosLink.click());
      expect(mocks.openUrl).toHaveBeenCalledWith("https://apps.apple.com/app/domios");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders all not-ready states and routes General help and Turn on Mesh", async () => {
    mocks.invoke.mockResolvedValue({ ok: true });
    const store = muxStoreWithGeneral("Rollo");
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <MuxStateStoreContext.Provider value={store}>
            <PhoneDoorContent
              mode="popover"
              meshEnabled={false}
              loading={false}
              network={null}
              serve={null}
              apiPort={7685}
            />
          </MuxStateStoreContext.Provider>,
        ),
      );
      expect(host.textContent).toContain("Mesh is off, so a phone can't connect.");
      await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
      expect(mocks.invoke).toHaveBeenCalledWith("mesh_set_enabled", { enabled: true });

      const onAskedGeneral = vi.fn();
      await act(async () =>
        root.render(
          <MuxStateStoreContext.Provider value={store}>
            <PhoneDoorContent
              mode="popover"
              meshEnabled
              loading={false}
              network={{
                transport: {
                  display_name: "Tailscale",
                  state: "not_installed",
                  identity: null,
                  network_name: null,
                  addresses: [],
                  peer_listener: true,
                  encrypted: true,
                  setup_actions: [],
                },
              }}
              serve={null}
              apiPort={7685}
              onAskedGeneral={onAskedGeneral}
            />
          </MuxStateStoreContext.Provider>,
        ),
      );
      expect(host.textContent).toContain("The phone connects through Tailscale.");
      const askBtn = host.querySelector<HTMLButtonElement>("button")!;
      expect(askBtn.textContent).toBe("Ask Rollo to help");
      await act(async () => askBtn.click());
      expect(mocks.invoke).toHaveBeenCalledWith(
        "chat_send_text",
        expect.objectContaining({ tabId: "tab-general" }),
      );
      expect(onAskedGeneral).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows paired phones with inline single-step remove confirmation and keeps browser link in Mesh card menu", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mobile_phones_list") {
        return {
          phones: [
            { id: "p-1", name: "Samsung A53", created_at_ms: 1000, last_used_at_ms: 2000, connected: true },
          ],
        };
      }
      if (cmd === "mobile_phone_revoke") return { ok: true };
      if (cmd === "mobile_pair_create_code") {
        return {
          code_id: "cid-1",
          code: "code000000000000000001",
          expires_in_secs: 300,
          machine_name: "Studio",
          addresses: ["https://studio.tail1234.ts.net"],
        };
      }
      return { ok: true };
    });

    const copied: string[] = [];
    const opened: string[] = [];
    const config = { api: { port: 7685, token: "owner-token" }, mesh: { enabled: true } } as AppConfig;
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <MeshPhoneCard
            config={config}
            machineName="Studio"
            network={{ web_listener: "100.64.1.2:7685" }}
            serve={{ installed: true, active: true, snapshot: webUiSnapshot("ready") }}
            loading={false}
            onOpenBrowser={(link) => opened.push(link)}
            onCopyLink={async (link) => {
              copied.push(link);
            }}
            onWebUiAction={async () => {}}
            onTurnOnMesh={async () => {}}
          />,
        ),
      );

      expect(host.textContent).toContain("Samsung A53");
      const removeIcon = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Samsung A53"]')!;
      await act(async () => removeIcon.click());
      const confirmBtn = Array.from(host.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Remove",
      )!;
      await act(async () => confirmBtn.click());
      expect(mocks.invoke).toHaveBeenCalledWith("mobile_phone_revoke", { phoneId: "p-1" });
      expect(host.textContent).not.toContain("Samsung A53");

      const more = host.querySelector<HTMLButtonElement>('button[aria-label="Browser access options"]')!;
      await act(async () => more.click());
      const copyBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
        (btn) => btn.textContent?.includes("Copy link"),
      )!;
      await act(async () => copyBtn.click());
      expect(copied).toHaveLength(1);
      expect(copied[0]).not.toContain("code000000000000000001");
      expect(opened).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows Couldn't remove when revocation fails", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mobile_phones_list") {
        return {
          phones: [
            { id: "p-2", name: "Pixel 9", created_at_ms: 1000, last_used_at_ms: 1000, connected: false },
          ],
        };
      }
      if (cmd === "mobile_phone_revoke") throw new Error("network");
      return {};
    });
    const root = createRoot(host);
    try {
      await act(async () => root.render(<PairedPhonesList active />));
      await act(async () =>
        host.querySelector<HTMLButtonElement>('button[aria-label="Remove Pixel 9"]')!.click(),
      );
      const confirmBtn = Array.from(host.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Remove",
      )!;
      await act(async () => confirmBtn.click());
      expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't remove");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps a pending-removal phone visible with restart warning and Retry until revocation succeeds", async () => {
    let pending = true;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mobile_phones_list") {
        return {
          phones: pending
            ? [
                {
                  id: "p-3",
                  name: "Galaxy S24",
                  created_at_ms: 1000,
                  last_used_at_ms: 2000,
                  connected: false,
                  pending_removal: true,
                },
              ]
            : [],
        };
      }
      if (cmd === "mobile_phone_revoke") {
        pending = false;
        return { ok: true };
      }
      return {};
    });
    const root = createRoot(host);
    try {
      await act(async () => root.render(<PairedPhonesList active />));
      expect(host.textContent).toContain("Galaxy S24");
      expect(host.textContent).toContain("Not removed yet");
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("come back after a restart");
      const retryBtn = Array.from(host.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Retry",
      )!;
      expect(retryBtn).toBeDefined();
      await act(async () => retryBtn.click());
      expect(mocks.invoke).toHaveBeenCalledWith("mobile_phone_revoke", { phoneId: "p-3" });
      expect(host.textContent).not.toContain("Galaxy S24");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
