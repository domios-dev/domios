import { describe, expect, it } from "vitest";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import {
  APP_ASK_MAX_ELEMENTS,
  APP_ASK_QUESTION_MAX,
  APP_ASK_STATE_MAX,
  APP_ASK_TITLE_MAX,
  appAskButtonLabel,
  appAskContextLine,
  appAskShortcutLabel,
  buildWorkspaceAppAskMessage,
  filterInspectElementsInRegion,
  isAppAskShortcut,
  normalizeAppAskRegion,
  resolveWorkspaceAppAskTarget,
  summarizeWorkspaceAppState,
  toWindowCaptureRect,
  type AppAskTabCandidate,
  type AppInspectNode,
} from "./workspaceAppAskModel";

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app_vid_1",
    slug: "video-studio",
    workspace_id: "ws-studio",
    title: "Video Studio",
    saved: true,
    source: { kind: "dir", path: "/apps/video-studio" },
    serve_url: "http://127.0.0.1:41234/apps/app_vid_1/index.html", frame_url: "http://127.0.0.1:41234/apps/app_vid_1/index.html",
    controller_tab_id: null,
    controller_tab_title: null,
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

describe("normalizeAppAskRegion", () => {
  it("normalizes reversed and out-of-bounds drags into frame px and 0..100 percent bounds", () => {
    const region = normalizeAppAskRegion(
      { x: 420.4, y: 260.6 },
      { x: -15, y: 60.2 },
      { width: 800, height: 500 },
    );
    expect(region).toEqual({
      x: 0,
      y: 60,
      width: 420,
      height: 201,
      frameWidth: 800,
      frameHeight: 500,
      xPct: 0,
      yPct: 12,
      wPct: 52.5,
      hPct: 40.2,
    });
  });

  it("rejects drags smaller than minimum side or with invalid geometry", () => {
    expect(
      normalizeAppAskRegion({ x: 10, y: 10 }, { x: 13, y: 40 }, { width: 400, height: 300 }),
    ).toBeNull();
    expect(
      normalizeAppAskRegion({ x: 10, y: 10 }, { x: 40, y: 12 }, { width: 400, height: 300 }),
    ).toBeNull();
    expect(
      normalizeAppAskRegion({ x: Number.NaN, y: 10 }, { x: 50, y: 50 }, { width: 400, height: 300 }),
    ).toBeNull();
    expect(
      normalizeAppAskRegion({ x: 10, y: 10 }, { x: 50, y: 50 }, { width: 0, height: 300 }),
    ).toBeNull();
  });

  it("maps a frame region into clamped window viewport coordinates", () => {
    const rect = toWindowCaptureRect(
      { left: 120, top: 40, width: 800, height: 600 },
      { x: 50, y: 25, width: 300, height: 200 },
      { width: 1000, height: 700 },
    );
    expect(rect).toEqual({
      x: 170,
      y: 65,
      width: 300,
      height: 200,
      viewportWidth: 1000,
      viewportHeight: 700,
    });

    const clamped = toWindowCaptureRect(
      { left: 900, top: 650, width: 400, height: 300 },
      { x: 20, y: 10, width: 200, height: 100 },
      { width: 1000, height: 700 },
    );
    expect(clamped).toEqual({
      x: 920,
      y: 660,
      width: 80,
      height: 40,
      viewportWidth: 1000,
      viewportHeight: 700,
    });
  });
});

describe("filterInspectElementsInRegion", () => {
  const region = { xPct: 20, yPct: 10, wPct: 40, hPct: 30 }; // [20..60, 10..40]

  it("keeps intersecting elements, drops non-overlapping and unnamed full-viewport wrappers, and prioritizes agent_id", () => {
    const tree: AppInspectNode[] = [
      {
        role: "main",
        name: "Studio",
        bounds: { x: 0, y: 0, w: 100, h: 100 }, // 10000 area, no agent_id -> wrapper skipped
        children: [
          {
            role: "generic",
            bounds: { x: 25, y: 15, w: 20, h: 10 }, // generic without agent_id -> skipped
            children: [
              {
                role: "button",
                name: "Export clip",
                agent_id: "export-btn",
                bounds: { x: 28, y: 18, w: 10, h: 5 },
              },
            ],
          },
          {
            role: "slider",
            name: "Timeline zoom",
            bounds: { x: 22, y: 12, w: 30, h: 4 },
          },
          {
            role: "button",
            name: "Outside button",
            agent_id: "outside-btn",
            bounds: { x: 70, y: 50, w: 15, h: 5 },
          },
        ],
      },
    ];

    const result = filterInspectElementsInRegion(tree, region);
    expect(result.totalMatched).toBe(2);
    expect(result.truncatedCount).toBe(0);
    expect(result.elements).toEqual([
      { role: "button", name: "Export clip", agentId: "export-btn" },
      { role: "slider", name: "Timeline zoom", agentId: null },
    ]);
  });

  it("caps elements at APP_ASK_MAX_ELEMENTS and reports truncated count", () => {
    const tree: AppInspectNode[] = Array.from({ length: APP_ASK_MAX_ELEMENTS + 5 }, (_, index) => ({
      role: "button",
      name: `Track ${index + 1}`,
      bounds: { x: 25, y: 15, w: 8, h: 4 },
    }));

    const result = filterInspectElementsInRegion(tree, region);
    expect(result.elements).toHaveLength(APP_ASK_MAX_ELEMENTS);
    expect(result.totalMatched).toBe(APP_ASK_MAX_ELEMENTS + 5);
    expect(result.truncatedCount).toBe(5);
  });

  it("returns empty list when inspect tree is missing", () => {
    expect(filterInspectElementsInRegion(undefined, region)).toEqual({
      elements: [],
      totalMatched: 0,
      truncatedCount: 0,
    });
  });
});

describe("resolveWorkspaceAppAskTarget", () => {
  const controller: AppAskTabCandidate = { id: "tab-ctrl", title: "EditorAgent", role: "Worker" };
  const teamOrch: AppAskTabCandidate = {
    id: "tab-orch",
    title: "StudioLead",
    role: "Manager",
    role_profile: "orchestrator",
    team_id: "team_studio",
  };
  const teamWorker: AppAskTabCandidate = {
    id: "tab-worker",
    title: "RenderWorker",
    role: "Worker",
    role_profile: "worker",
    team_id: "team_studio",
  };
  const general: AppAskTabCandidate = {
    id: "tab-gen",
    title: "General",
    role: "Manager",
    role_profile: "general_agent",
    protected: true,
  };

  it("prefers explicit controller tab when live", () => {
    const res = resolveWorkspaceAppAskTarget(
      makeApp({ controller_tab_id: "tab-ctrl", scope: { kind: "team", team_id: "team_studio" } }),
      [controller, teamOrch, general],
    );
    expect(res).toEqual({
      status: "owner",
      target: {
        tabId: "tab-ctrl",
        sendTabId: "tab-ctrl",
        label: "EditorAgent",
        reason: "controller",
      },
    });
  });

  it("routes tab-scoped apps to their owner tab", () => {
    const res = resolveWorkspaceAppAskTarget(
      makeApp({ controller_tab_id: null, scope: { kind: "tab", tab_id: "tab-ctrl" } }),
      [controller, general],
    );
    expect(res).toEqual({
      status: "owner",
      target: {
        tabId: "tab-ctrl",
        sendTabId: "tab-ctrl",
        label: "EditorAgent",
        reason: "owner_tab",
      },
    });
  });

  it("routes team-bundled and team-scoped apps to the team Orchestrator, never a worker", () => {
    const res = resolveWorkspaceAppAskTarget(
      makeApp({ bundled_by_team: "team_studio", scope: { kind: "team", team_id: "team_studio" } }),
      [teamWorker, teamOrch, general],
    );
    expect(res).toEqual({
      status: "owner",
      target: {
        tabId: "tab-orch",
        sendTabId: "tab-orch",
        label: "StudioLead",
        reason: "team_orchestrator",
      },
    });

    const noOrch = resolveWorkspaceAppAskTarget(
      makeApp({ bundled_by_team: "team_studio", scope: { kind: "team", team_id: "team_studio" } }),
      [teamWorker, general],
    );
    expect(noOrch).toEqual({
      status: "unowned",
      generalFallback: {
        tabId: "tab-gen",
        sendTabId: "tab-gen",
        label: "General",
        reason: "general_fallback",
      },
    });
  });

  it("marks general-scoped/unowned apps as unowned and offers General when available", () => {
    const withGeneral = resolveWorkspaceAppAskTarget(
      makeApp({ scope: { kind: "general" } }),
      [teamWorker],
      { generalTab: general },
    );
    expect(withGeneral).toEqual({
      status: "unowned",
      generalFallback: {
        tabId: "tab-gen",
        sendTabId: "tab-gen",
        label: "General",
        reason: "general_fallback",
      },
    });

    const withoutGeneral = resolveWorkspaceAppAskTarget(
      makeApp({ scope: { kind: "general" } }),
      [teamWorker],
    );
    expect(withoutGeneral).toEqual({ status: "unowned", generalFallback: null });
  });

  it("prefixes sendTabId for remote mesh apps", () => {
    const res = resolveWorkspaceAppAskTarget(
      makeApp({ controller_tab_id: "remote-tab-1", controller_tab_title: "RemoteCtrl" }),
      [],
      { peerId: "peer-abc" },
    );
    expect(res).toEqual({
      status: "owner",
      target: {
        tabId: "remote-tab-1",
        sendTabId: "mesh:peer-abc/remote-tab-1",
        label: "RemoteCtrl",
        reason: "controller",
      },
    });
  });
});

describe("summarizeWorkspaceAppState and buildWorkspaceAppAskMessage", () => {
  const region = normalizeAppAskRegion(
    { x: 80, y: 40 },
    { x: 400, y: 180 },
    { width: 800, height: 400 },
  )!;

  it("summarizes non-empty app state with priority keys and enforces the character cap", () => {
    expect(summarizeWorkspaceAppState(null)).toBeNull();
    expect(summarizeWorkspaceAppState({})).toBeNull();
    expect(summarizeWorkspaceAppState({ extra: 1, view: "timeline", selection: "clip-4" })).toBe(
      '{"view":"timeline","selection":"clip-4","extra":1}',
    );
    const huge = summarizeWorkspaceAppState({ summary: "x".repeat(APP_ASK_STATE_MAX + 200) });
    expect(huge).not.toBeNull();
    expect(huge!.length).toBeLessThanOrEqual(APP_ASK_STATE_MAX);
    expect(huge!.endsWith("…")).toBe(true);
  });

  it("excludes host-injected theme and --ct-* keys so app fields fit within the summary budget", () => {
    const themeVars = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`--ct-token-${index}`, `#${String(index).padStart(6, "0")}`]),
    );
    const summary = summarizeWorkspaceAppState({
      theme: { name: "tokyo-night", vars: themeVars },
      vars: themeVars,
      "--ct-bg": "#0d1117",
      uiTheme: { mode: "dark", vars: themeVars },
      ui: { theme: { mode: "dark", vars: themeVars }, "ui theme": "dark" },
      project: "audio-studio-demo",
      revision: 12,
    });
    expect(summary).toBe('{"project":"audio-studio-demo","revision":12}');
    expect(summarizeWorkspaceAppState({ theme: { vars: themeVars }, "--ct-fg": "#fff" })).toBeNull();
  });

  it("builds a message with attachment tag, app identity, state, bounds, elements, and verbatim question", () => {
    const question = "Why is the waveform clipped here?\nLine 2 with <raw> & \"quotes\"";
    const msg = buildWorkspaceAppAskMessage({
      app: makeApp({ state: { view: "mixer", track: "vocals" } }),
      region,
      question,
      imagePath: "/tmp/domios/images/crop-1.png",
      elements: [
        { role: "button", name: "Mute", agentId: "track-mute" },
        { role: "slider", name: "Gain", agentId: null },
      ],
      elementsTruncated: 3,
    });

    expect(msg).toContain("## App area question");
    expect(msg).toContain('<domios type="attachment" kind="image" path="/tmp/domios/images/crop-1.png" />');
    expect(msg).toContain("**App:** Video Studio (`video-studio`, `app_vid_1`)");
    expect(msg).toContain('**View/State:** {"view":"mixer","track":"vocals"}');
    expect(msg).toContain("**Region:** 320×140 at (80, 40) in frame px (10%, 10%, 40%×35% of 800×400)");
    expect(msg).toContain('- button "Mute" [data-agent-id=track-mute]');
    expect(msg).toContain('- slider "Gain"');
    expect(msg).toContain("- … and 3 more");
    expect(msg.endsWith(`**Question:**\n${question}`)).toBe(true);
  });

  it("omits optional image, state, and elements cleanly and enforces title/question caps", () => {
    const longTitle = "A".repeat(APP_ASK_TITLE_MAX + 40);
    const longQuestion = "Q".repeat(APP_ASK_QUESTION_MAX + 50);
    const msg = buildWorkspaceAppAskMessage({
      app: makeApp({ title: longTitle, slug: null, state: null }),
      region,
      question: longQuestion,
    });

    expect(msg).not.toContain('type="attachment"');
    expect(msg).not.toContain("**View/State:**");
    expect(msg).not.toContain("**Elements in region:**");
    const appLine = msg.split("\n").find((line) => line.startsWith("**App:**"))!;
    expect(appLine.length).toBeLessThan(APP_ASK_TITLE_MAX + 40);
    const questionBody = msg.slice(msg.indexOf("**Question:**\n") + "**Question:**\n".length);
    expect(questionBody.length).toBe(APP_ASK_QUESTION_MAX);
    expect(questionBody.endsWith("…")).toBe(true);
  });

  it("formats a compact context line for the composer", () => {
    expect(appAskContextLine(makeApp(), region, 2)).toBe(
      "Area 320×140 at (80, 40) · Video Studio · 2 elements",
    );
    expect(appAskContextLine(makeApp(), region, 0)).toBe(
      "Area 320×140 at (80, 40) · Video Studio",
    );
  });
});

describe("isAppAskShortcut", () => {
  const keyEvent = (
    overrides: Partial<{
      code: string;
      key: string;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      repeat: boolean;
    }> = {},
  ) => ({
    code: "KeyA",
    key: "A",
    ctrlKey: false,
    metaKey: false,
    shiftKey: true,
    altKey: false,
    repeat: false,
    ...overrides,
  });

  it("matches Ctrl+Shift+A off macOS and Cmd+Shift+A on macOS strictly by e.code", () => {
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true }), false)).toBe(true);
    expect(isAppAskShortcut(keyEvent({ metaKey: true }), true)).toBe(true);

    // Non-Latin keyboard layouts keep physical code="KeyA" while e.key differs.
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, key: "Ф" }), false)).toBe(true);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, key: "Α" }), false)).toBe(true);
    expect(isAppAskShortcut(keyEvent({ metaKey: true, key: "ش" }), true)).toBe(true);
  });

  it("rejects wrong modifiers, wrong code, repeats, and e.key-only matches", () => {
    expect(isAppAskShortcut(keyEvent({ metaKey: true }), false)).toBe(false);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true }), true)).toBe(false);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, metaKey: true }), false)).toBe(false);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, metaKey: true }), true)).toBe(false);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, shiftKey: false }), false)).toBe(false);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isAppAskShortcut(keyEvent({ ctrlKey: true, repeat: true }), false)).toBe(false);
    // Physical key Q mapped to 'A' on AZERTY must not match because code !== "KeyA".
    expect(isAppAskShortcut(keyEvent({ code: "KeyQ", key: "A", ctrlKey: true }), false)).toBe(false);
  });

  it("formats platform-specific shortcut and Ask button labels", () => {
    expect(appAskShortcutLabel(false)).toBe("Ctrl+Shift+A");
    expect(appAskShortcutLabel(true)).toBe("Cmd+Shift+A");
    expect(appAskButtonLabel(false)).toBe("Ask about an area (Ctrl+Shift+A)");
    expect(appAskButtonLabel(true)).toBe("Ask about an area (Cmd+Shift+A)");
  });
});
