import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type AppChannelCatalogStatus,
  type AvailableChannelApp,
} from "../../lib/workspaceApps";
import { StoreAppsTab, type StoreAppsData } from "./StoreAppsTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const staticChannelApp: AvailableChannelApp = {
  slug: "notes-board",
  title: "Notes Board",
  description: "Quick scratchpad for team notes",
  icon: "layout",
  channel: "codeterm-plugins",
  plugin_id: "notes-board",
  version: "1.0.0",
  when: ["take notes"],
  opens: [],
  has_backend: false,
  compatible: true,
  install: "domios app install notes-board",
};

const backendChannelApp: AvailableChannelApp = {
  slug: "studio-deck",
  title: "Studio Deck",
  description: "Timeline media editor",
  icon: "film",
  channel: "codeterm-plugins",
  plugin_id: "studio-deck",
  version: "1.2.0",
  when: ["edit media"],
  opens: ["media-project"],
  has_backend: true,
  backend_command: "node app/server.mjs",
  compatible: true,
  install: "domios app install studio-deck --yes",
};

const sensitivePermissionApp: AvailableChannelApp = {
  slug: "vault-helper",
  title: "Vault Helper",
  description: "Reads secrets with host permission",
  icon: "lock",
  channel: "codeterm-plugins",
  plugin_id: "vault-helper",
  version: "1.0.0",
  when: ["check vault"],
  opens: [],
  has_backend: false,
  sensitive_permissions: ["secrets", "subprocess(bw)"],
  compatible: true,
  install: "domios app install vault-helper --yes",
};

describe("StoreAppsTab official channel discovery and install", () => {
  let host: HTMLDivElement;
  let root: Root;
  let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let install: ReturnType<
    typeof vi.fn<(slug: string, scope?: unknown, options?: { acceptConsent?: boolean }) => Promise<void>>
  >;

  beforeEach(() => {
    refresh = vi.fn(async () => undefined);
    install = vi.fn(async () => undefined);
    __resetWorkspaceAppsStoreForTest();
    __setWorkspaceAppsClientForTest({ install });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    __resetWorkspaceAppsStoreForTest();
  });

  async function renderTab(
    available: AvailableChannelApp[],
    channel_status?: AppChannelCatalogStatus | null,
  ) {
    const data: StoreAppsData = {
      response: { active: [], saved: [], available, channel_status },
      loading: false,
      loaded: true,
      error: null,
      refresh,
    };
    await act(async () => {
      root.render(
        <StoreAppsTab
          data={data}
          filter="all"
          query=""
          onClearSearch={() => {}}
          onShowAll={() => {}}
          selectedId={null}
          onSelectId={() => {}}
        />,
      );
    });
  }

  it("shows uninstalled official channel apps and installs a static app in one click", async () => {
    await renderTab([staticChannelApp], { channel: "codeterm-plugins", state: "ready" });

    const card = host.querySelector('[data-testid="store-available-app-card"][data-app-slug="notes-board"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-app-installed")).toBe("false");
    expect(card?.textContent).toContain("Not installed");

    const installBtn = card?.querySelector<HTMLButtonElement>('[data-testid="store-available-app-install"]');
    expect(installBtn).not.toBeNull();
    await act(async () => {
      installBtn?.click();
    });

    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith("notes-board", undefined, { acceptConsent: false });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("requires owner consent review showing backend command before installing a backend app", async () => {
    await renderTab([backendChannelApp], { channel: "codeterm-plugins", state: "ready" });

    const card = host.querySelector('[data-testid="store-available-app-card"][data-app-slug="studio-deck"]');
    const installBtn = card?.querySelector<HTMLButtonElement>('[data-testid="store-available-app-install"]');
    await act(async () => {
      installBtn?.click();
    });

    // Clicking Install on a backend app opens the consent review sheet instead of silently bypassing consent.
    expect(install).not.toHaveBeenCalled();
    const consentSection = document.querySelector('[data-testid="store-available-app-backend-consent"]');
    expect(consentSection?.textContent).toContain("node app/server.mjs");

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="store-available-sheet-install"]');
    expect(confirmBtn?.textContent).toContain("Approve & install");
    await act(async () => {
      confirmBtn?.click();
    });

    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith("studio-deck", undefined, { acceptConsent: true });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("opens consent review showing requested host permissions for sensitive-permission apps without a backend", async () => {
    await renderTab([sensitivePermissionApp], { channel: "codeterm-plugins", state: "ready" });

    const card = host.querySelector('[data-testid="store-available-app-card"][data-app-slug="vault-helper"]');
    const installBtn = card?.querySelector<HTMLButtonElement>('[data-testid="store-available-app-install"]');
    await act(async () => {
      installBtn?.click();
    });

    expect(install).not.toHaveBeenCalled();
    const consentSection = document.querySelector('[data-testid="store-available-app-backend-consent"]');
    expect(consentSection?.textContent).toContain("secrets");
    expect(consentSection?.textContent).toContain("subprocess(bw)");

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="store-available-sheet-install"]');
    expect(confirmBtn?.textContent).toContain("Approve & install");
    await act(async () => {
      confirmBtn?.click();
    });

    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith("vault-helper", undefined, { acceptConsent: true });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("renders offline channel status calmly alongside cached official apps", async () => {
    await renderTab([staticChannelApp], {
      channel: "codeterm-plugins",
      state: "offline",
      message: "Offline — showing cached official apps.",
    });

    const notice = host.querySelector('[data-testid="store-apps-channel-status"]');
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("data-channel-state")).toBe("offline");
    expect(notice?.textContent).toContain("Offline — showing cached official apps.");
    expect(host.querySelector('[data-testid="store-apps-error"]')).toBeNull();
  });

  it("reports action failures with their operation and Dismiss instead of blaming loading apps", async () => {
    install.mockRejectedValueOnce(new Error("backend refused launch"));
    await renderTab([staticChannelApp], { channel: "codeterm-plugins", state: "ready" });

    const installBtn = host.querySelector<HTMLButtonElement>('[data-testid="store-available-app-install"]');
    await act(async () => {
      installBtn?.click();
    });

    const banner = host.querySelector('[data-testid="store-apps-error"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Could not install Notes Board.");
    expect(banner?.textContent).not.toContain("Could not load apps.");
    expect(banner?.textContent).not.toContain("Could not complete this operation.");
    const dismiss = banner?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismiss).not.toBeNull();
    expect(banner?.querySelector('button[aria-label="Retry"]')).toBeNull();

    await act(async () => {
      dismiss?.click();
    });
    expect(host.querySelector('[data-testid="store-apps-error"]')).toBeNull();
  });
});
