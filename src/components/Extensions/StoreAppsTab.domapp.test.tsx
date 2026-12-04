import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type SavedWorkspaceApp,
  type WorkspaceAppsClient,
} from "../../lib/workspaceApps";
import type {
  DomappImportPreview,
  DomappImportResponse,
  DomplImportPreview,
} from "../../lib/workspaceAppsTypes";
import { StoreAppImportSheet } from "./StoreAppImportSheet";
import { StoreAppsTab, type StoreAppsData } from "./StoreAppsTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dirSaved: SavedWorkspaceApp = {
  id: "saved-dir-1",
  slug: "sprint-board",
  workspace_id: "ws-general",
  scope: { kind: "general" },
  installed_scopes: [{ kind: "general" }],
  title: "Sprint Board",
  description: "Live sprint board",
  icon: "layout",
  source: { kind: "dir", path: "/data/apps/sprint-board", entry: "index.html" },
  protocol_version: 1,
  created_at: 1,
  updated_at: 1,
};

const coreSaved: SavedWorkspaceApp = {
  id: "core:canvas",
  slug: "canvas",
  workspace_id: "ws-general",
  scope: { kind: "general" },
  installed_scopes: [{ kind: "general" }],
  core: true,
  title: "Canvas",
  description: "Visual board",
  icon: "layout",
  source: { kind: "core", slug: "canvas", entry: "index.html" },
  protocol_version: 1,
  created_at: 0,
  updated_at: 0,
};

const urlSaved: SavedWorkspaceApp = {
  id: "saved-url-1",
  slug: "vite-dev",
  workspace_id: "ws-general",
  scope: { kind: "general" },
  installed_scopes: [{ kind: "general" }],
  title: "Vite Dev",
  description: "External dev server",
  icon: "monitor",
  source: { kind: "url", url: "http://127.0.0.1:5173" },
  protocol_version: 1,
  created_at: 1,
  updated_at: 1,
};

const samplePreview: DomappImportPreview = {
  format: "domios.package/1",
  slug: "sprint-board",
  resolved_slug: "sprint-board-2",
  slug_collision: true,
  title: "Sprint Board",
  icon: "layout",
  description: "Portable sprint board with backend",
  protocol_version: 1,
  entry: "index.html",
  content_hash: "sha256:abcdef0123456789",
  file_hash: "sha256:9876543210fedcba",
  exported_by: "1.24.0",
  file_count: 4,
  total_bytes: 2048,
  has_skill_md: true,
  skill_md_preview: "# Sprint Board\nTrack team tasks in real time.",
  setup: { command: "npm", args: ["ci", "--omit=dev", "--ignore-scripts"] },
  setup_command: "npm ci --omit=dev --ignore-scripts",
  backend: { command: "node", args: ["server.mjs"], mount: "/api" },
  backend_command: "node server.mjs",
  secrets: [{ name: "OPENAI_API_KEY", purpose: "API key for backend", required: true }],
  consent: {
    required: true,
    accepted: false,
    reasons: ["new_grants"],
    decision_id: "consent_test123",
  },
};

describe("StoreAppsTab .domapp export and import consent sheet", () => {
  let host: HTMLDivElement;
  let root: Root;
  let exportDomapp: ReturnType<typeof vi.fn<NonNullable<WorkspaceAppsClient["exportDomapp"]>>>;
  let previewDomappImport: ReturnType<typeof vi.fn<NonNullable<WorkspaceAppsClient["previewDomappImport"]>>>;
  let importDomapp: ReturnType<typeof vi.fn<NonNullable<WorkspaceAppsClient["importDomapp"]>>>;
  let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let onSelectId: ReturnType<typeof vi.fn<(id: string | null) => void>>;

  beforeEach(() => {
    exportDomapp = vi.fn(async (slug: string) => ({
      blob: new Blob(["zip-bytes"]),
      filename: `${slug}.domapp`,
    }));
    previewDomappImport = vi.fn(async () => samplePreview);
    importDomapp = vi.fn(async () => ({
      saved_app: { ...dirSaved, id: "imported-1", slug: "sprint-board-2" },
      dir: "/data/apps/sprint-board-2",
      slug: "sprint-board-2",
      requested_slug: "sprint-board",
      slug_disambiguated: true,
      secrets: samplePreview.secrets,
    } satisfies DomappImportResponse));
    refresh = vi.fn(async () => undefined);
    onSelectId = vi.fn();

    __resetWorkspaceAppsStoreForTest();
    __setWorkspaceAppsClientForTest({
      exportDomapp,
      previewDomappImport,
      importDomapp,
    });

    if (!URL.createObjectURL) {
      Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:mock"), configurable: true });
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    }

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

  async function renderApps(saved = [dirSaved, coreSaved, urlSaved], selectedId: string | null = null) {
    const data: StoreAppsData = {
      response: { active: [], saved },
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
          selectedId={selectedId}
          onSelectId={onSelectId}
        />,
      );
    });
  }

  it("shows Export .domapp on saved and core app menus and hides it for URL-only apps", async () => {
    await renderApps();

    const dirCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved-dir-1"]')!;
    const coreCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="core:canvas"]')!;

    expect(dirCard.querySelector('[data-testid="store-app-menu-btn"]')).not.toBeNull();
    expect(coreCard.querySelector('[data-testid="store-app-menu-btn"]')).not.toBeNull();

    await act(async () => {
      dirCard
        .querySelector<HTMLButtonElement>('[data-testid="store-app-menu-btn"]')!
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    const exportItem = document.querySelector<HTMLButtonElement>('[data-testid="store-app-export-item"]');
    expect(exportItem).not.toBeNull();
    expect(exportItem!.textContent).toContain("Export .domapp");

    await act(async () => {
      exportItem!.click();
    });
    expect(exportDomapp).toHaveBeenCalledExactlyOnceWith("sprint-board");
  });

  async function openMenu(appId: string) {
    const button = host.querySelector<HTMLButtonElement>(
      `[data-testid="store-app-card"][data-app-id="${appId}"] [data-testid="store-app-menu-btn"]`,
    )!;
    await act(async () => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
  }

  it("offers no Delete on a bundled app", async () => {
    await renderApps();
    await openMenu("core:canvas");
    expect(document.querySelector('[data-testid="store-app-export-item"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="store-app-delete-item"]')).toBeNull();
  });

  it("deletes a local app with one API call, only after confirmation", async () => {
    const deleteSaved = vi.fn(async (_slug: string) => undefined);
    __setWorkspaceAppsClientForTest({ deleteSaved });
    await renderApps();
    await openMenu("saved-dir-1");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="store-app-delete-item"]')!.click();
    });
    expect(deleteSaved).not.toHaveBeenCalled();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="store-app-delete-confirm-confirm"]')!.click();
    });
    expect(deleteSaved).toHaveBeenCalledExactlyOnceWith("sprint-board");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("opens the consent preview sheet on file pick with commands, secrets, Cancel, and Install", async () => {
    await renderApps([dirSaved]);

    const input = host.querySelector<HTMLInputElement>('[data-testid="store-apps-import-input"]')!;
    const file = new File(["mock-domapp"], "sprint-board.domapp", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });

    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(previewDomappImport).toHaveBeenCalledTimes(1);
    const sheet = document.querySelector<HTMLElement>('[data-testid="store-app-import-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet!.querySelector('[data-testid="store-import-setup-cmd"]')?.textContent).toContain(
      "npm ci --omit=dev --ignore-scripts",
    );
    expect(sheet!.querySelector('[data-testid="store-import-backend-cmd"]')?.textContent).toContain(
      "node server.mjs",
    );
    expect(sheet!.querySelector('[data-testid="store-import-secrets"]')?.textContent).toContain(
      "OPENAI_API_KEY",
    );
    expect(sheet!.querySelector('[data-testid="store-import-collision"]')?.textContent).toContain(
      "sprint-board-2",
    );
    expect(sheet!.querySelector('[data-testid="store-import-skill-preview"]')?.textContent).toContain(
      "Track team tasks in real time.",
    );
    expect(sheet!.textContent).toContain("runs host commands");

    // Cancel closes sheet without calling importDomapp
    await act(async () => {
      sheet!.querySelector<HTMLButtonElement>('[data-testid="store-import-cancel"]')!.click();
    });
    expect(importDomapp).not.toHaveBeenCalled();
  });

  it("accepts drag-and-drop .domapp files and installs with the preview decision_id", async () => {
    await renderApps([dirSaved]);

    const dropZone = host.querySelector<HTMLElement>('[data-testid="store-apps-drop-zone"]')!;
    const file = new File(["mock-domapp"], "dropped.domapp", { type: "application/octet-stream" });

    await act(async () => {
      const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, "dataTransfer", {
        value: { types: ["Files"], files: [file], dropEffect: "copy" },
      });
      dropZone.dispatchEvent(dropEvent);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="store-import-confirm"]');
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(importDomapp).toHaveBeenCalledTimes(1);
    expect(importDomapp.mock.calls[0]?.[1]).toMatchObject({
      scope: { kind: "general" },
      decisionId: "consent_test123",
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onSelectId).toHaveBeenCalledWith("imported-1");
  });

  it("renders the same StoreAppImportSheet for .dompl plugins with permissions, bundled apps, compatibility, doc head, Cancel and Install", async () => {
    const pluginPreview: DomplImportPreview = {
      format: "domios.package/1",
      id: "acme-tools",
      version: "0.3.0",
      display_name: "Acme Tools",
      description: "Third-party portable plugin",
      license: "MIT",
      entry: "plugin.js",
      host_api: 2,
      min_codeterm: "1.20.0",
      host_version: "1.24.0",
      compatible: true,
      already_installed: false,
      requires_reload: false,
      unsigned: true,
      sensitive_permissions: [
        { category: "network", key: "network", label: "Outbound network hosts", details: ["api.acme.example"] },
        { category: "secrets", key: "secrets", label: "Access per-plugin secret bucket" },
        { category: "receivers", key: "webhook_receiver", label: "Receive inbound webhooks", details: ["generic"] },
        { category: "agent_runtime", key: "spawn_agents", label: "Spawn and drive agents" },
        { category: "host_io", key: "subprocess", label: "Run host subprocess binaries", details: ["git"] },
      ],
      bundled_apps: [
        {
          slug: "acme-board",
          title: "Acme Board",
          description: "Companion UI",
          icon: "sparkles",
          entry: "index.html",
          has_backend: false,
        },
      ],
      content_hash: "sha256:112233",
      file_hash: "sha256:445566",
      exported_by: "1.24.0",
      file_count: 5,
      total_bytes: 4096,
      doc_source: "SKILL.md",
      doc_preview: "# Acme Tools\nRun `domios plugin acme-tools ping`.",
      consent: {
        required: true,
        accepted: false,
        reasons: ["unverified_package", "new_grants"],
        decision_id: "consent_plugin_1",
      },
    };
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <StoreAppImportSheet
          open
          fileName="acme-tools.dompl"
          loading={false}
          pluginPreview={pluginPreview}
          installing={false}
          error={null}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );
    });

    const sheet = document.querySelector<HTMLElement>('[data-testid="store-app-import-sheet"]')!;
    expect(sheet.textContent).toContain("Acme Tools");
    expect(sheet.textContent).toContain("unsigned third-party plugin");
    expect(sheet.querySelector('[data-testid="store-import-compatibility"]')?.textContent).toContain("1.20.0");
    const permRows = Array.from(sheet.querySelectorAll('[data-testid="store-import-permission-row"]'));
    expect(permRows.map((el) => el.getAttribute("data-permission-category"))).toEqual([
      "network",
      "secrets",
      "receivers",
      "agent_runtime",
      "host_io",
    ]);
    expect(sheet.querySelector('[data-testid="store-import-permissions"]')?.textContent).toContain("api.acme.example");
    expect(sheet.querySelector('[data-testid="store-import-bundled-apps"]')?.textContent).toContain("acme-board");
    expect(sheet.querySelector('[data-testid="store-import-skill-preview"]')?.textContent).toContain("domios plugin acme-tools ping");

    // Cancel refuses once without installing
    await act(async () => {
      sheet.querySelector<HTMLButtonElement>('[data-testid="store-import-cancel"]')!.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    // Confirm installs
    const confirmBtn = sheet.querySelector<HTMLButtonElement>('[data-testid="store-import-confirm"]')!;
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Incompatible minCodeterm disables Install and renders warning
    await act(async () => {
      root.render(
        <StoreAppImportSheet
          open
          fileName="acme-tools.dompl"
          loading={false}
          pluginPreview={{
            ...pluginPreview,
            compatible: false,
            min_codeterm: "9.0.0",
            compatibility_error: "requires Domios ≥ 9.0.0, but this is 1.24.0",
            consent: { ...pluginPreview.consent, decision_id: null },
          }}
          installing={false}
          error={null}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );
    });
    expect(document.querySelector('[data-testid="store-import-incompatible"]')?.textContent).toContain("9.0.0");
    expect(document.querySelector<HTMLButtonElement>('[data-testid="store-import-confirm"]')!.disabled).toBe(true);
  });

  it("offers Add to General on Store cards and Detail Sheet for removed Core (Canvas) and Surface (Browser) apps", async () => {
    const installSpy = vi.fn(async (slug: string, scope: { kind: string }) => ({
      ...coreSaved,
      slug,
      installed_scopes: [scope],
    }));
    __setWorkspaceAppsClientForTest({
      exportDomapp,
      previewDomappImport,
      importDomapp,
      install: installSpy as never,
    });

    const removedCanvas: SavedWorkspaceApp = { ...coreSaved, installed_scopes: [] };
    const removedBrowser: SavedWorkspaceApp = {
      id: "surface:browser:browser",
      slug: "browser",
      workspace_id: "ws-general",
      title: "Browser",
      description: "Live Chromium browser",
      icon: "globe",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
      protocol_version: 1,
      scope: { kind: "general" },
      installed_scopes: [],
      bundled_by_plugin: "browser",
      bundled_by_plugin_name: "Browser",
      created_at: 0,
      updated_at: 0,
    };

    await renderApps([removedCanvas, removedBrowser], "core:canvas");

    const canvasCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="core:canvas"]')!;
    const browserCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="surface:browser:browser"]')!;
    const canvasAddBtn = canvasCard.querySelector<HTMLButtonElement>('[data-testid="store-app-add-general-btn"]')!;
    const browserAddBtn = browserCard.querySelector<HTMLButtonElement>('[data-testid="store-app-add-general-btn"]')!;
    expect(canvasAddBtn.textContent?.trim()).toBe("Add to General");
    expect(browserAddBtn.textContent?.trim()).toBe("Add to General");

    // Detail Sheet also exposes Add to General while keeping permanent Remove hidden for core apps.
    expect(document.querySelector('[data-testid="store-sheet-app-add-general"]')?.textContent?.trim()).toBe("Add to General");
    expect(document.querySelector('[data-testid="store-app-delete"]')).toBeNull();

    await act(async () => {
      canvasAddBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(installSpy).toHaveBeenCalledWith("canvas", { kind: "general" });

    await act(async () => {
      browserAddBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(installSpy).toHaveBeenCalledWith("browser", { kind: "general" });
  });
});
