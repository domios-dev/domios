export type ActiveElementFocusKind =
  | "none"
  | "self"
  | "inert"
  | "non_editable"
  | "editable"
  | "dialog";

export type SelectionOrigin = "user" | "background";

export interface ComposerAutoFocusInput {
  isActive: boolean;
  justActivated: boolean;
  userInitiated: boolean;
  windowFocused: boolean;
  coarsePointer: boolean;
  hasPendingSecureInput: boolean;
  composerFocusable: boolean;
  activeElementKind: ActiveElementFocusKind;
  modalDialogOpen: boolean;
}

export type ComposerAutoFocusReason =
  | "focus"
  | "inactive"
  | "not_activated"
  | "not_user_initiated"
  | "window_unfocused"
  | "coarse_pointer"
  | "pending_secure_input"
  | "composer_not_focusable"
  | "already_focused"
  | "active_editable"
  | "active_dialog"
  | "modal_dialog_open";

export interface ComposerAutoFocusDecision {
  shouldFocus: boolean;
  reason: ComposerAutoFocusReason;
}

export function decideComposerAutoFocus(input: ComposerAutoFocusInput): ComposerAutoFocusDecision {
  if (!input.isActive) return { shouldFocus: false, reason: "inactive" };
  if (!input.justActivated) return { shouldFocus: false, reason: "not_activated" };
  if (!input.userInitiated) return { shouldFocus: false, reason: "not_user_initiated" };
  if (!input.windowFocused) return { shouldFocus: false, reason: "window_unfocused" };
  if (input.coarsePointer) return { shouldFocus: false, reason: "coarse_pointer" };
  if (input.hasPendingSecureInput) return { shouldFocus: false, reason: "pending_secure_input" };
  if (!input.composerFocusable) return { shouldFocus: false, reason: "composer_not_focusable" };
  if (input.activeElementKind === "self") return { shouldFocus: false, reason: "already_focused" };
  if (input.activeElementKind === "editable") return { shouldFocus: false, reason: "active_editable" };
  if (input.activeElementKind === "dialog") return { shouldFocus: false, reason: "active_dialog" };
  if (input.modalDialogOpen) return { shouldFocus: false, reason: "modal_dialog_open" };
  return { shouldFocus: true, reason: "focus" };
}

export interface FocusSelectionSnapshot {
  workspaces: ReadonlyArray<{ id: string; tabs: readonly string[]; active_tab_id?: string | null }>;
  tabs: Readonly<Record<string, unknown>>;
  active_workspace_id: string | null;
  activeTabIds: Readonly<Record<string, string | undefined>>;
  focused_tab_id: string | null;
}

export function activeFocusTabId(state: FocusSelectionSnapshot): string | null {
  const activeWorkspace = state.active_workspace_id
    ? state.workspaces.find((ws) => ws.id === state.active_workspace_id)
    : undefined;
  const selectedTabId = state.active_workspace_id
    ? state.activeTabIds[state.active_workspace_id] ?? activeWorkspace?.active_tab_id ?? null
    : null;
  const focusedTabId = state.focused_tab_id;
  if (focusedTabId && focusedTabId in state.tabs && (!activeWorkspace || activeWorkspace.tabs.includes(focusedTabId))) {
    return focusedTabId;
  }
  return selectedTabId ?? (focusedTabId && focusedTabId in state.tabs ? focusedTabId : null);
}

export function isBackgroundSelectionActivation(
  selectionOrigin: SelectionOrigin | undefined,
  selectionSeq: number | undefined,
  lastSeenSelectionSeq: number | null,
): boolean {
  if (selectionOrigin === "user") return false;
  if (selectionSeq === undefined) return true;
  return selectionSeq !== lastSeenSelectionSeq;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const CONTENT_EDITABLE_SELECTOR = '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const EDITABLE_ROLE_SELECTOR = '[role="textbox"], [role="searchbox"], [role="combobox"]';
const DIALOG_SELECTOR = 'dialog, [role="dialog"], [role="alertdialog"]';
const OPEN_MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog[open]';

export function isCoarseOrNoHoverPointer(win: Pick<Window, "matchMedia"> | null | undefined): boolean {
  if (!win || typeof win.matchMedia !== "function") return false;
  return Boolean(
    win.matchMedia("(pointer: coarse)")?.matches
    || win.matchMedia("(hover: none)")?.matches,
  );
}

export function isWindowFocused(doc: Document): boolean {
  return (typeof doc.hasFocus !== "function" || doc.hasFocus()) && doc.visibilityState !== "hidden";
}

export function isComposerTextareaFocusable(textarea: HTMLTextAreaElement | null): boolean {
  return Boolean(
    textarea
    && textarea.isConnected
    && !textarea.disabled
    && !textarea.readOnly
    && textarea.closest("[inert]") === null,
  );
}

export function classifyActiveElement(
  activeElement: Element | null,
  targetTextarea: HTMLElement | null,
): ActiveElementFocusKind {
  if (!activeElement) return "none";
  if (activeElement === targetTextarea) return "self";
  const doc = activeElement.ownerDocument;
  if (activeElement === doc?.body || activeElement === doc?.documentElement) return "none";
  if (!activeElement.isConnected || activeElement.closest("[inert]") !== null) return "inert";
  if (
    EDITABLE_TAGS.has(activeElement.tagName)
    || (activeElement as { isContentEditable?: boolean }).isContentEditable === true
    || activeElement.closest(CONTENT_EDITABLE_SELECTOR) !== null
    || activeElement.closest(EDITABLE_ROLE_SELECTOR) !== null
  ) {
    return "editable";
  }
  const activeDialog = activeElement.closest(DIALOG_SELECTOR);
  if (activeDialog && (!targetTextarea || !activeDialog.contains(targetTextarea))) {
    return "dialog";
  }
  return "non_editable";
}

export function hasOpenExternalModalDialog(
  doc: Document,
  targetTextarea: HTMLElement | null,
): boolean {
  for (const dialog of doc.querySelectorAll(OPEN_MODAL_DIALOG_SELECTOR)) {
    if (dialog.closest("[inert]") !== null) continue;
    if (targetTextarea && dialog.contains(targetTextarea)) continue;
    return true;
  }
  return false;
}
