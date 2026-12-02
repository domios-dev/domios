import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type SavedWorkspaceApp,
  type WorkspaceAppsClient,
} from "../../lib/workspaceApps";
import type { DomappImportPreview, DomappImportResponse } from "../../lib/workspaceAppsTypes";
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
  format: "domios.domapp/1",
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
    const urlCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved-url-1"]')!;

    expect(dirCard.querySelector('[data-testid="store-app-menu-btn"]')).not.toBeNull();
    expect(coreCard.querySelector('[data-testid="store-app-menu-btn"]')).not.toBeNull();
    expect(urlCard.querySelector('[data-testid="store-app-menu-btn"]')).toBeNull();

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
});
