import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import {
  activeFocusTabId,
  classifyActiveElement,
  decideComposerAutoFocus,
  hasOpenExternalModalDialog,
  isBackgroundSelectionActivation,
  isCoarseOrNoHoverPointer,
  isComposerTextareaFocusable,
  isWindowFocused,
  type ComposerAutoFocusInput,
} from "./composerAutoFocus";
import { buildInitialState } from "../../store/multiplexer/initialState";
import { reducer } from "../../store/multiplexer/reducer";
import type { ExtendedState } from "../../store/multiplexer/tree";

function baseInput(overrides: Partial<ComposerAutoFocusInput> = {}): ComposerAutoFocusInput {
  return {
    isActive: true,
    justActivated: true,
    userInitiated: true,
    windowFocused: true,
    coarsePointer: false,
    hasPendingSecureInput: false,
    composerFocusable: true,
    activeElementKind: "none",
    modalDialogOpen: false,
    ...overrides,
  };
}

test("focuses on desktop user-initiated activation when nothing editable or modal holds focus", () => {
  for (const activeElementKind of ["none", "inert", "non_editable"] as const) {
    assert.deepEqual(
      decideComposerAutoFocus(baseInput({ activeElementKind })),
      { shouldFocus: true, reason: "focus" },
    );
  }
});

test("rejects every negative guard with its exact reason", () => {
  const cases: Array<[Partial<ComposerAutoFocusInput>, string]> = [
    [{ isActive: false }, "inactive"],
    [{ justActivated: false }, "not_activated"],
    [{ userInitiated: false }, "not_user_initiated"],
    [{ windowFocused: false }, "window_unfocused"],
    [{ coarsePointer: true }, "coarse_pointer"],
    [{ hasPendingSecureInput: true }, "pending_secure_input"],
    [{ composerFocusable: false }, "composer_not_focusable"],
    [{ activeElementKind: "self" }, "already_focused"],
    [{ activeElementKind: "editable" }, "active_editable"],
    [{ activeElementKind: "dialog" }, "active_dialog"],
    [{ modalDialogOpen: true }, "modal_dialog_open"],
  ];
  for (const [overrides, reason] of cases) {
    assert.deepEqual(decideComposerAutoFocus(baseInput(overrides)), { shouldFocus: false, reason });
  }
});

test("background selection activation treats undefined origin and initial boot state as background", () => {
  const initial = buildInitialState();
  assert.equal(initial.selectionOrigin, "background");
  assert.equal(initial.selectionSeq, 0);
  assert.equal(isBackgroundSelectionActivation(initial.selectionOrigin, initial.selectionSeq, null), true);
  assert.equal(isBackgroundSelectionActivation(undefined, undefined, null), true);
  assert.equal(isBackgroundSelectionActivation(undefined, 0, null), true);
  assert.equal(isBackgroundSelectionActivation("user", 2, 1), false);
  assert.equal(isBackgroundSelectionActivation("background", undefined, null), true);
  assert.equal(isBackgroundSelectionActivation("background", 1, null), true);
  assert.equal(isBackgroundSelectionActivation("background", 2, 1), true);
  assert.equal(isBackgroundSelectionActivation("background", 1, 1), false);
});

test("activeFocusTabId picks the active workspace's focused or selected tab across docked and workspace switches", () => {
  const tabs = { "tab-docked": {}, "tab-selected": {}, "tab-other-ws": {} };
  const workspaces = [
    { id: "ws-1", tabs: ["tab-docked", "tab-selected"], active_tab_id: "tab-selected" },
    { id: "ws-2", tabs: ["tab-other-ws"], active_tab_id: "tab-other-ws" },
  ];
  assert.equal(activeFocusTabId({
    workspaces, tabs, active_workspace_id: "ws-1", activeTabIds: { "ws-1": "tab-selected", "ws-2": "tab-other-ws" }, focused_tab_id: "tab-selected",
  }), "tab-selected");
  assert.equal(activeFocusTabId({
    workspaces, tabs, active_workspace_id: "ws-1", activeTabIds: { "ws-1": "tab-selected", "ws-2": "tab-other-ws" }, focused_tab_id: "tab-docked",
  }), "tab-docked");
  assert.equal(activeFocusTabId({
    workspaces, tabs, active_workspace_id: "ws-2", activeTabIds: { "ws-1": "tab-selected", "ws-2": "tab-other-ws" }, focused_tab_id: "tab-selected",
  }), "tab-other-ws");
  assert.equal(activeFocusTabId({
    workspaces, tabs, active_workspace_id: "ws-1", activeTabIds: { "ws-1": "tab-selected" }, focused_tab_id: "tab-closed",
  }), "tab-selected");
});

test("detects coarse pointer and no-hover media queries", () => {
  const mkWin = (matches: Record<string, boolean>) => ({
    matchMedia: (query: string) => ({ matches: Boolean(matches[query]) }) as MediaQueryList,
  });
  assert.equal(isCoarseOrNoHoverPointer(mkWin({})), false);
  assert.equal(isCoarseOrNoHoverPointer(mkWin({ "(pointer: coarse)": true })), true);
  assert.equal(isCoarseOrNoHoverPointer(mkWin({ "(hover: none)": true })), true);
  assert.equal(isCoarseOrNoHoverPointer(null), false);
});

test("classifies active elements, inert outgoing tabs, editable controls, and dialogs", () => {
  const win = new Window({ url: "http://localhost/" });
  const doc = win.document as unknown as Document;

  const target = doc.createElement("textarea");
  const button = doc.createElement("button");
  const renameInput = doc.createElement("input");
  const otherComposer = doc.createElement("textarea");
  const editableDiv = doc.createElement("div");
  editableDiv.setAttribute("contenteditable", "true");
  const combobox = doc.createElement("div");
  combobox.setAttribute("role", "combobox");

  const inertTab = doc.createElement("div");
  inertTab.setAttribute("inert", "");
  const outgoingComposer = doc.createElement("textarea");
  inertTab.appendChild(outgoingComposer);

  const externalDialog = doc.createElement("div");
  externalDialog.setAttribute("role", "dialog");
  externalDialog.setAttribute("aria-modal", "true");
  const dialogButton = doc.createElement("button");
  externalDialog.appendChild(dialogButton);

  doc.body.append(target, button, renameInput, otherComposer, editableDiv, combobox, inertTab, externalDialog);

  assert.equal(classifyActiveElement(null, target), "none");
  assert.equal(classifyActiveElement(doc.body, target), "none");
  assert.equal(classifyActiveElement(target, target), "self");
  assert.equal(classifyActiveElement(button, target), "non_editable");
  assert.equal(classifyActiveElement(renameInput, target), "editable");
  assert.equal(classifyActiveElement(otherComposer, target), "editable");
  assert.equal(classifyActiveElement(editableDiv, target), "editable");
  assert.equal(classifyActiveElement(combobox, target), "editable");
  assert.equal(classifyActiveElement(outgoingComposer, target), "inert");
  assert.equal(classifyActiveElement(dialogButton, target), "dialog");

  assert.equal(hasOpenExternalModalDialog(doc, target), true);
  externalDialog.setAttribute("inert", "");
  assert.equal(hasOpenExternalModalDialog(doc, target), false);
  externalDialog.removeAttribute("inert");
  externalDialog.appendChild(target);
  assert.equal(hasOpenExternalModalDialog(doc, target), false);
  assert.equal(classifyActiveElement(dialogButton, target), "non_editable");

  assert.equal(isComposerTextareaFocusable(target), true);
  target.readOnly = true;
  assert.equal(isComposerTextareaFocusable(target), false);
  target.readOnly = false;
  externalDialog.setAttribute("inert", "");
  assert.equal(isComposerTextareaFocusable(target), false);

  assert.equal(isWindowFocused(doc), true);
  Object.defineProperty(doc, "hasFocus", { configurable: true, value: () => false });
  assert.equal(isWindowFocused(doc), false);

  win.close();
});

test("multiplexer reducer distinguishes user tab switches from background snapshots and restores", () => {
  const initial: ExtendedState = {
    workspaces: [{ id: "ws-1", name: "Main", tabs: ["tab-a", "tab-b"], active_tab_id: "tab-a", cwd: "/repo" }],
    tabs: {
      "tab-a": { id: "tab-a", title: "A", tab_type: "Terminal", pty_id: null, cwd: "/repo", workspace_id: "ws-1" },
      "tab-b": { id: "tab-b", title: "B", tab_type: "Terminal", pty_id: null, cwd: "/repo", workspace_id: "ws-1" },
    },
    teams: [],
    active_workspace_id: "ws-1",
    focused_tab_id: "tab-a",
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: { "ws-1": "tab-a" },
    generation: 1,
    pendingCloses: [],
  };

  const userSwitched = reducer(initial, { type: "SET_ACTIVE_TAB", workspaceId: "ws-1", tabId: "tab-b", source: "user" });
  assert.equal(userSwitched.selectionOrigin, "user");
  const userSeq = userSwitched.selectionSeq;
  assert.ok(typeof userSeq === "number" && userSeq > 0);

  const unchangedSnapshot = reducer(userSwitched, {
    type: "SET_STATE",
    pageOwnedSelection: true,
    state: {
      workspaces: [{ id: "ws-1", name: "Main", tabs: ["tab-a", "tab-b"], active_tab_id: "tab-b", cwd: "/repo" }],
      tabs: userSwitched.tabs,
      active_workspace_id: "ws-1",
      focused_tab_id: "tab-b",
      generation: 2,
    },
  });
  assert.equal(unchangedSnapshot.selectionOrigin, "user");
  assert.equal(unchangedSnapshot.selectionSeq, userSeq);

  const backgroundSwitch = reducer(unchangedSnapshot, {
    type: "SET_STATE",
    pageOwnedSelection: false,
    state: {
      workspaces: [{ id: "ws-1", name: "Main", tabs: ["tab-a", "tab-b"], active_tab_id: "tab-a", cwd: "/repo" }],
      tabs: userSwitched.tabs,
      active_workspace_id: "ws-1",
      focused_tab_id: "tab-a",
      generation: 3,
    },
  });
  assert.equal(backgroundSwitch.selectionOrigin, "background");
  assert.ok((backgroundSwitch.selectionSeq ?? 0) > userSeq);

  const restoreWs = reducer(initial, { type: "SET_ACTIVE_WORKSPACE", id: "ws-1", source: "restore" });
  assert.equal(restoreWs.selectionOrigin, "background");
  assert.equal(restoreWs.selectionNavigated, true);

  const restoreSwitched = reducer(initial, { type: "SET_ACTIVE_TAB", workspaceId: "ws-1", tabId: "tab-a", source: "restore" });
  assert.equal(restoreSwitched.selectionOrigin, "background");
  assert.equal(restoreSwitched.selectionNavigated, true);
});
