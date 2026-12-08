import fs from "node:fs";
import path from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { DOMIOS_APP_PROTOCOL } from "./workspaceAppBridgeModel";
import {
  buildDomiosInspectMessage,
  createHostInspectRelay,
  formatInspectOutline,
  selectInspectTargetFrame,
  type InspectFrameRegistration,
  type InspectNode,
  type WorkspaceAppInspectResponse,
  type WorkspaceAppInspectSnapshot,
} from "./workspaceAppInspectModel";

const BRIDGE_JS_PATH = path.resolve(
  process.cwd(),
  "src-tauri/crates/codeterm-service-core/src/service/workspace_apps/app_server/bridge.js",
);
// The app server fills in this instance's Domios UI origins, as it does when serving bridge.js.
const HOST_ORIGIN = "http://tauri.localhost";
const BRIDGE_JS_SOURCE = fs
  .readFileSync(BRIDGE_JS_PATH, "utf8")
  .replace("/*__DOMIOS_HOST_ORIGINS__*/[]", JSON.stringify([HOST_ORIGIN]));

interface BridgeHarness {
  win: Window;
  parentWin: { postMessage: ReturnType<typeof vi.fn> };
  inspect: (opts?: {
    requestId?: string;
    within?: string | null;
    depth?: number;
    maxLines?: number;
    appTarget?: string;
  }) => { ok: boolean; snapshot?: WorkspaceAppInspectSnapshot; error?: string };
  dispose: () => void;
}

function createBridgeHarness(html: string, opts?: { width?: number; height?: number }): BridgeHarness {
  const win = new Window({
    url: "http://127.0.0.1:43210/apps/app_demo/index.html",
    width: opts?.width ?? 1000,
    height: opts?.height ?? 500,
  });
  win.document.write(html);
  win.document.close();

  const parentWin = { postMessage: vi.fn() };
  Object.defineProperty(win, "parent", { value: parentWin, configurable: true });

  const runBridge = new Function("window", "document", "CustomEvent", BRIDGE_JS_SOURCE);
  runBridge(win, win.document, win.CustomEvent);

  const inspect = (req?: {
    requestId?: string;
    within?: string | null;
    depth?: number;
    maxLines?: number;
    appTarget?: string;
  }) => {
    parentWin.postMessage.mockClear();
    const requestId = req?.requestId ?? "ins_test_1";
    const ev = new win.MessageEvent("message", {
      data: {
        protocol: DOMIOS_APP_PROTOCOL,
        type: "domios:inspect",
        requestId,
        within: req?.within ?? null,
        depth: req?.depth ?? 6,
        maxLines: req?.maxLines ?? 120,
        appTarget: req?.appTarget ?? "app_demo",
      },
      source: parentWin as unknown as Window,
      origin: HOST_ORIGIN,
    });
    win.dispatchEvent(ev);
    const calls = parentWin.postMessage.mock.calls;
    const match = calls.find(
      ([msg]) => msg && typeof msg === "object" && msg.type === "domios:inspect-result" && msg.requestId === requestId,
    );
    if (!match) {
      throw new Error(`bridge.js did not post domios:inspect-result for ${requestId}`);
    }
    return match[0] as { ok: boolean; snapshot?: WorkspaceAppInspectSnapshot; error?: string };
  };

  return {
    win,
    parentWin,
    inspect,
    dispose: () => {
      void win.happyDOM.close();
    },
  };
}

function flattenNodes(nodes: readonly InspectNode[]): InspectNode[] {
  const out: InspectNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children) out.push(...flattenNodes(n.children));
  }
  return out;
}

describe("embedded bridge.js domios:inspect snapshot builder", () => {
  it("extracts roles, accessible names, states, values, levels, data-agent-id, and percent bounds", () => {
    const harness = createBridgeHarness(`
      <!doctype html>
      <html>
        <head><title>Video Studio</title></head>
        <body>
          <header>
            <h1>Video Studio</h1>
            <div role="toolbar" aria-label="Actions">
              <button id="export-btn" disabled>Export</button>
              <button aria-label="Toggle Inspector" aria-expanded="true">I</button>
            </div>
          </header>
          <main>
            <ul role="list" aria-label="Timeline" data-agent-id="timeline">
              <li data-agent-id="slot-S03" aria-selected="true">
                <span>S03 · planned · 3.0s</span>
                <button aria-label="Preview S03"><svg aria-hidden="true"><path d="M0 0"/></svg></button>
              </li>
            </ul>
            <label for="clip-title">Clip title</label>
            <input id="clip-title" type="text" value="Intro shot" />
            <input id="muted-cb" type="checkbox" aria-label="Mute audio" checked />
          </main>
        </body>
      </html>
    `);

    try {
      const exportBtn = harness.win.document.getElementById("export-btn")!;
      exportBtn.getBoundingClientRect = () => new harness.win.DOMRect(900, 10, 80, 20);
      const titleInput = harness.win.document.getElementById("clip-title") as unknown as HTMLElement;
      titleInput.focus();

      const res = harness.inspect();
      expect(res.ok).toBe(true);
      const snap = res.snapshot!;
      expect(snap.matched).toBe(true);
      expect(snap.title).toBe("Video Studio");
      expect(snap.viewport).toEqual({ width: 1000, height: 500 });
      expect(snap.warnings).toEqual([]);

      const all = flattenNodes(snap.tree);
      const heading = all.find((n) => n.role === "heading");
      expect(heading).toMatchObject({ role: "heading", name: "Video Studio", level: 1 });

      const exportNode = all.find((n) => n.role === "button" && n.name === "Export");
      expect(exportNode).toMatchObject({
        role: "button",
        name: "Export",
        states: ["disabled"],
        bounds: { x: 90, y: 2, w: 8, h: 4 },
      });

      const toggleBtn = all.find((n) => n.name === "Toggle Inspector");
      expect(toggleBtn?.states).toContain("expanded");

      const slot = all.find((n) => n.agent_id === "slot-S03");
      expect(slot).toMatchObject({
        role: "listitem",
        name: "S03 · planned · 3.0s",
        agent_id: "slot-S03",
        states: ["selected"],
      });
      expect(slot?.children?.map((c) => c.name)).toEqual(["Preview S03"]);

      const textbox = all.find((n) => n.role === "textbox");
      expect(textbox).toMatchObject({
        role: "textbox",
        name: "Clip title",
        value: "Intro shot",
      });
      expect(textbox?.states).toContain("focused");

      const cb = all.find((n) => n.role === "checkbox");
      expect(cb).toMatchObject({ role: "checkbox", name: "Mute audio", states: ["checked"] });
    } finally {
      harness.dispose();
    }
  });

  it("skips hidden and non-rendered nodes while flattening presentational wrappers", () => {
    const harness = createBridgeHarness(`
      <!doctype html>
      <html>
        <body>
          <script>var ignored = 1;</script>
          <style>.hidden { display: none; }</style>
          <button hidden>Hidden attr</button>
          <button aria-hidden="true">Aria hidden</button>
          <button style="display: none">Display none</button>
          <button style="visibility: hidden">Visibility hidden</button>
          <div inert><button>Inert child</button></div>
          <input type="hidden" value="csrf-token" />
          <div role="presentation">
            <div role="none">
              <button>Visible inside presentation</button>
            </div>
          </div>
          <img src="bg.png" alt="" />
        </body>
      </html>
    `);

    try {
      const res = harness.inspect();
      const all = flattenNodes(res.snapshot!.tree);
      expect(all.map((n) => `${n.role}:${n.name ?? ""}`)).toEqual([
        "button:Visible inside presentation",
      ]);
      const raw = JSON.stringify(res.snapshot);
      expect(raw).not.toContain("Hidden attr");
      expect(raw).not.toContain("Aria hidden");
      expect(raw).not.toContain("Display none");
      expect(raw).not.toContain("Visibility hidden");
      expect(raw).not.toContain("Inert child");
      expect(raw).not.toContain("csrf-token");
    } finally {
      harness.dispose();
    }
  });

  it("redacts type=password and autocomplete credential fields before leaving the frame", () => {
    const harness = createBridgeHarness(`
      <!doctype html>
      <html>
        <body>
          <input aria-label="Username" type="text" autocomplete="username" value="alice" />
          <input aria-label="Password" type="password" value="super-secret-pw" />
          <input aria-label="OTP" type="text" autocomplete="one-time-code" value="918273" />
          <input aria-label="Card" type="text" autocomplete="section-billing cc-number" value="4111-1111" />
          <input aria-label="New key" type="text" autocomplete="new-password" value="tok_live_xyz" />
        </body>
      </html>
    `);

    try {
      const res = harness.inspect();
      const raw = JSON.stringify(res.snapshot);
      expect(raw).not.toContain("super-secret-pw");
      expect(raw).not.toContain("918273");
      expect(raw).not.toContain("4111-1111");
      expect(raw).not.toContain("tok_live_xyz");

      const all = flattenNodes(res.snapshot!.tree);
      expect(all.find((n) => n.name === "Username")?.value).toBe("alice");
      expect(all.find((n) => n.name === "Password")?.value).toBe("[redacted]");
      expect(all.find((n) => n.name === "OTP")?.value).toBe("[redacted]");
      expect(all.find((n) => n.name === "Card")?.value).toBe("[redacted]");
      expect(all.find((n) => n.name === "New key")?.value).toBe("[redacted]");
    } finally {
      harness.dispose();
    }
  });

  it("reports unnamed interactive controls as warnings", () => {
    const harness = createBridgeHarness(`
      <!doctype html>
      <html>
        <body>
          <button aria-label="Named action">Go</button>
          <button id="icon-only"><svg aria-hidden="true"><path d="M1 1"/></svg></button>
          <input type="text" />
        </body>
      </html>
    `);

    try {
      const res = harness.inspect();
      const warnings = res.snapshot!.warnings;
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toMatchObject({ kind: "unnamed_control", role: "button" });
      expect(warnings[1]).toMatchObject({ kind: "unnamed_control", role: "textbox" });
    } finally {
      harness.dispose();
    }
  });

  it("supports --within by data-agent-id and role:name, and reports unmatched selectors honestly", () => {
    const harness = createBridgeHarness(`
      <!doctype html>
      <html>
        <body>
          <section aria-label="Inspector">
            <button>Apply</button>
          </section>
          <ul aria-label="Timeline">
            <li data-agent-id="slot-S03">
              <span>S03 · ready</span>
              <button>Trim</button>
            </li>
          </ul>
        </body>
      </html>
    `);

    try {
      const byId = harness.inspect({ within: "slot-S03" }).snapshot!;
      expect(byId.matched).toBe(true);
      expect(byId.tree).toHaveLength(1);
      expect(byId.tree[0]).toMatchObject({ role: "listitem", agent_id: "slot-S03", name: "S03 · ready" });
      expect(byId.tree[0].children?.map((c) => c.name)).toEqual(["Trim"]);

      const byHashId = harness.inspect({ within: "#slot-S03" }).snapshot!;
      expect(byHashId.matched).toBe(true);
      expect(byHashId.tree[0].agent_id).toBe("slot-S03");

      const byRoleName = harness.inspect({ within: "region:inspector" }).snapshot!;
      expect(byRoleName.matched).toBe(true);
      expect(byRoleName.tree).toHaveLength(1);
      expect(byRoleName.tree[0]).toMatchObject({ role: "region", name: "Inspector" });
      expect(byRoleName.tree[0].children?.map((c) => c.name)).toEqual(["Apply"]);

      const missing = harness.inspect({ within: "slot-999" }).snapshot!;
      expect(missing.matched).toBe(false);
      expect(missing.tree).toEqual([]);
    } finally {
      harness.dispose();
    }
  });

  it("folds subtrees exceeding --depth or --max-lines with omitted counts and expand hints", () => {
    const harness = createBridgeHarness(`
      <!doctype html>
      <html>
        <body>
          <section aria-label="Timeline" data-agent-id="timeline">
            <ul aria-label="Tracks">
              <li data-agent-id="slot-S01"><button>A</button><button>B</button></li>
              <li data-agent-id="slot-S02"><button>C</button><button>D</button></li>
              <li data-agent-id="slot-S03"><button>E</button><button>F</button></li>
            </ul>
          </section>
        </body>
      </html>
    `);

    try {
      const depthFolded = harness.inspect({ depth: 2, appTarget: "app_vid" }).snapshot!;
      expect(depthFolded.truncated).toBe(true);
      const listNode = depthFolded.tree[0].children?.[0];
      expect(listNode?.role).toBe("list");
      expect(listNode?.folded).toEqual({
        count: 9,
        expand: 'domios app inspect app_vid --within "list:Tracks"',
      });

      const budgetFolded = harness.inspect({ depth: 10, maxLines: 4, appTarget: "app_vid" }).snapshot!;
      expect(budgetFolded.truncated).toBe(true);
      expect(budgetFolded.included_nodes).toBe(4);
      expect(budgetFolded.total_nodes).toBe(11);
      const foldedNodes = flattenNodes(budgetFolded.tree).filter((n) => n.folded);
      expect(foldedNodes.length).toBeGreaterThan(0);
    } finally {
      harness.dispose();
    }
  });

  it("ignores domios:inspect messages from untrusted sources", () => {
    const harness = createBridgeHarness("<!doctype html><html><body><button>Safe</button></body></html>");
    try {
      harness.parentWin.postMessage.mockClear();
      harness.win.dispatchEvent(
        new harness.win.MessageEvent("message", {
          data: { protocol: DOMIOS_APP_PROTOCOL, type: "domios:inspect", requestId: "spoofed" },
          source: harness.win as unknown as Window,
        }),
      );
      expect(harness.parentWin.postMessage).not.toHaveBeenCalled();
    } finally {
      harness.dispose();
    }
  });
});

describe("workspaceAppInspectModel pure selection, outline, and host relay", () => {
  it("selects focused desktop frame first, otherwise most recently active frame", () => {
    const frames: InspectFrameRegistration[] = [
      { frame_id: "web-1", client_kind: "web", focused: true, last_active_at: 9_000 },
      { frame_id: "desk-focused", client_kind: "desktop", focused: true, last_active_at: 2_000 },
      { frame_id: "desk-bg", client_kind: "desktop", focused: false, last_active_at: 8_000 },
    ];
    expect(selectInspectTargetFrame(frames)?.frame_id).toBe("desk-focused");

    const noFocusedDesktop: InspectFrameRegistration[] = [
      { frame_id: "desk-old", client_kind: "desktop", focused: false, last_active_at: 1_000 },
      { frame_id: "web-new", client_kind: "web", focused: true, last_active_at: 5_000 },
    ];
    expect(selectInspectTargetFrame(noFocusedDesktop)?.frame_id).toBe("web-new");

    const tieTimestamp: InspectFrameRegistration[] = [
      { frame_id: "web-tie", client_kind: "web", focused: false, last_active_at: 5_000 },
      { frame_id: "desk-tie", client_kind: "desktop", focused: false, last_active_at: 5_000 },
    ];
    expect(selectInspectTargetFrame(tieTimestamp)?.frame_id).toBe("desk-tie");

    expect(selectInspectTargetFrame([])).toBeNull();
  });

  it("formats live outlines, folds, redacted values, warnings, and honest no-frame replies", () => {
    const liveResponse: WorkspaceAppInspectResponse = {
      live: true,
      app_id: "app_demo",
      slug: "video-studio",
      title: "Video Studio",
      url: "/apps/app_demo/index.html",
      viewport: { width: 1280, height: 800 },
      within: null,
      matched: true,
      depth: 6,
      max_lines: 120,
      truncated: true,
      total_nodes: 6,
      included_nodes: 3,
      client: { frame_id: "f1", kind: "desktop", focused: true, last_active_at: 100 },
      tree: [
        { role: "button", name: "Export", states: ["disabled"], bounds: { x: 90, y: 2, w: 8, h: 4 } },
        {
          role: "listitem",
          name: "S03 · planned · 3.0s",
          agent_id: "slot-S03",
          states: ["selected"],
          bounds: { x: 10, y: 60, w: 20, h: 12 },
          folded: { count: 3, expand: "domios app inspect app_demo --within slot-S03" },
        },
        { role: "textbox", name: "API key", value: "[redacted]", bounds: { x: 10, y: 20, w: 30, h: 5 } },
      ],
      warnings: [
        { kind: "unnamed_control", role: "button", message: "unnamed button at [84%,2% 3%x4%]" },
      ],
    };

    expect(formatInspectOutline(liveResponse)).toEqual([
      "# Video Studio (app_demo) — desktop, focused, 1280x800",
      'button "Export" [disabled] [90%,2% 8%x4%]',
      'listitem "S03 · planned · 3.0s" #slot-S03 [selected] [10%,60% 20%x12%]',
      "  ... (+3 nodes; run: domios app inspect app_demo --within slot-S03)",
      'textbox "API key" value=[redacted] [10%,20% 30%x5%]',
      "",
      "Warnings (1):",
      "- unnamed button at [84%,2% 3%x4%]",
    ]);

    const offlineResponse: WorkspaceAppInspectResponse = {
      live: false,
      app_id: "app_demo",
      reason: "no_live_frame",
      message: "No live frame is currently open for 'Video Studio' (app_demo).",
    };
    expect(formatInspectOutline(offlineResponse)).toEqual([
      "No live frame is currently open for 'Video Studio' (app_demo).",
    ]);
  });

  it("relays targeted requests, ignores foreign frames, drops stale generations, and reports missing frames", async () => {
    let generation = 1;
    const posted: unknown[] = [];
    const submitted: unknown[] = [];
    let frameReady = true;

    const relay = createHostInspectRelay({
      appId: "app_demo",
      frameId: "frame_1",
      getGeneration: () => generation,
      postToFrame: (msg) => {
        if (!frameReady) return false;
        posted.push(msg);
        return true;
      },
      submitResult: async (payload) => {
        submitted.push(payload);
      },
    });

    // Foreign frame_id or app_id is ignored.
    expect(
      relay.handleRequest({
        request_id: "ins_foreign",
        app_id: "app_demo",
        target_frame_id: "frame_other",
      }),
    ).toBe(false);
    expect(posted).toHaveLength(0);

    // Targeted request posts domios:inspect and delivers matching result.
    expect(
      relay.handleRequest({
        request_id: "ins_1",
        app_id: "app_demo",
        target_frame_id: "frame_1",
        within: "slot-S03",
        depth: 4,
        max_lines: 50,
      }),
    ).toBe(true);
    expect(posted[0]).toEqual(
      buildDomiosInspectMessage({
        request_id: "ins_1",
        app_id: "app_demo",
        target_frame_id: "frame_1",
        within: "slot-S03",
        depth: 4,
        max_lines: 50,
      }),
    );

    expect(
      relay.handleFrameResult({
        requestId: "ins_1",
        ok: true,
        snapshot: { tree: [] },
      }),
    ).toBe(true);
    expect(submitted).toEqual([
      { request_id: "ins_1", frame_id: "frame_1", ok: true, snapshot: { tree: [] } },
    ]);

    // Stale generation result is ignored after frame reload.
    expect(
      relay.handleRequest({
        request_id: "ins_stale",
        app_id: "app_demo",
        target_frame_id: "frame_1",
      }),
    ).toBe(true);
    generation += 1;
    expect(
      relay.handleFrameResult({
        requestId: "ins_stale",
        ok: true,
        snapshot: { tree: [] },
      }),
    ).toBe(false);
    expect(submitted).toHaveLength(1);

    // Unavailable iframe reports failure immediately instead of hanging.
    frameReady = false;
    expect(
      relay.handleRequest({
        request_id: "ins_no_frame",
        app_id: "app_demo",
        target_frame_id: "frame_1",
      }),
    ).toBe(false);
    expect(submitted[1]).toEqual({
      request_id: "ins_no_frame",
      frame_id: "frame_1",
      ok: false,
      error: "frame_unavailable",
    });
  });
});

describe("embedded bridge.js domios:ask-shortcut forward", () => {
  it("prevents default and forwards Ctrl+Shift+A (including non-Latin layouts) off macOS", () => {
    const harness = createBridgeHarness("<!doctype html><html><body><button>Play</button></body></html>");
    try {
      Object.defineProperty(harness.win.navigator, "platform", {
        value: "Win32",
        configurable: true,
      });

      const matchEv = new harness.win.KeyboardEvent("keydown", {
        code: "KeyA",
        key: "Ф",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      harness.win.document.body.dispatchEvent(matchEv);

      expect(matchEv.defaultPrevented).toBe(true);
      expect(harness.parentWin.postMessage).toHaveBeenCalledWith(
        { protocol: DOMIOS_APP_PROTOCOL, type: "domios:ask-shortcut" },
        HOST_ORIGIN,
      );

      harness.parentWin.postMessage.mockClear();
      const nonMatchEv = new harness.win.KeyboardEvent("keydown", {
        code: "KeyA",
        key: "a",
        ctrlKey: true,
        shiftKey: false,
        bubbles: true,
        cancelable: true,
      });
      harness.win.document.body.dispatchEvent(nonMatchEv);
      expect(nonMatchEv.defaultPrevented).toBe(false);
      expect(harness.parentWin.postMessage).not.toHaveBeenCalled();

      const metaEv = new harness.win.KeyboardEvent("keydown", {
        code: "KeyA",
        key: "A",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      harness.win.document.body.dispatchEvent(metaEv);
      expect(metaEv.defaultPrevented).toBe(false);
      expect(harness.parentWin.postMessage).not.toHaveBeenCalled();
    } finally {
      harness.dispose();
    }
  });

  it("uses Cmd+Shift+A on macOS and ignores Ctrl+Shift+A and repeats", () => {
    const harness = createBridgeHarness("<!doctype html><html><body><input /></body></html>");
    try {
      Object.defineProperty(harness.win.navigator, "platform", {
        value: "MacIntel",
        configurable: true,
      });

      const ctrlEv = new harness.win.KeyboardEvent("keydown", {
        code: "KeyA",
        key: "A",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      harness.win.document.body.dispatchEvent(ctrlEv);
      expect(ctrlEv.defaultPrevented).toBe(false);
      expect(harness.parentWin.postMessage).not.toHaveBeenCalled();

      const repeatEv = new harness.win.KeyboardEvent("keydown", {
        code: "KeyA",
        key: "A",
        metaKey: true,
        shiftKey: true,
        repeat: true,
        bubbles: true,
        cancelable: true,
      });
      harness.win.document.body.dispatchEvent(repeatEv);
      expect(repeatEv.defaultPrevented).toBe(false);
      expect(harness.parentWin.postMessage).not.toHaveBeenCalled();

      const cmdEv = new harness.win.KeyboardEvent("keydown", {
        code: "KeyA",
        key: "Ф",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      harness.win.document.body.dispatchEvent(cmdEv);
      expect(cmdEv.defaultPrevented).toBe(true);
      expect(harness.parentWin.postMessage).toHaveBeenCalledWith(
        { protocol: DOMIOS_APP_PROTOCOL, type: "domios:ask-shortcut" },
        HOST_ORIGIN,
      );
    } finally {
      harness.dispose();
    }
  });
});

describe("embedded bridge.js host binding", () => {
  const fromHost = (harness: BridgeHarness, data: Record<string, unknown>, origin = HOST_ORIGIN) =>
    harness.win.dispatchEvent(
      new harness.win.MessageEvent("message", {
        data: { protocol: DOMIOS_APP_PROTOCOL, ...data },
        source: harness.parentWin as unknown as Window,
        origin,
      }),
    );
  const bridgeApi = (harness: BridgeHarness) =>
    (harness.win as unknown as { domios: { keepAliveWhenHidden: (active: boolean) => boolean } }).domios;

  it("talks only to Domios: a page framing the app from elsewhere gets nothing and drives nothing", () => {
    const harness = createBridgeHarness("<!doctype html><html><body><button>Safe</button></body></html>");
    try {
      harness.parentWin.postMessage.mockClear();
      fromHost(harness, { type: "domios:inspect", requestId: "foreign", appTarget: "app_demo" }, "https://evil.example");
      expect(harness.parentWin.postMessage).not.toHaveBeenCalled();

      bridgeApi(harness).keepAliveWhenHidden(true);
      for (const [, target] of harness.parentWin.postMessage.mock.calls) expect(target).toBe(HOST_ORIGIN);
    } finally {
      harness.dispose();
    }
  });

  it("restates a keepalive lease taken before the host's init", () => {
    const harness = createBridgeHarness("<!doctype html><html><body></body></html>");
    try {
      bridgeApi(harness).keepAliveWhenHidden(true);
      harness.parentWin.postMessage.mockClear();
      fromHost(harness, { type: "domios:init", appId: "app_demo" });
      expect(harness.parentWin.postMessage).toHaveBeenCalledWith(
        { protocol: DOMIOS_APP_PROTOCOL, type: "domios:keepalive", active: true },
        HOST_ORIGIN,
      );

      bridgeApi(harness).keepAliveWhenHidden(false);
      harness.parentWin.postMessage.mockClear();
      fromHost(harness, { type: "domios:init", appId: "app_demo" });
      const restated = harness.parentWin.postMessage.mock.calls.filter(
        ([msg]) => msg && typeof msg === "object" && msg.type === "domios:keepalive",
      );
      expect(restated).toHaveLength(0);
    } finally {
      harness.dispose();
    }
  });
});
