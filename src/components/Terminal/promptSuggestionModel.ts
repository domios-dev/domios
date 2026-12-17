export interface PromptSuggestionPayload {
  tab_id?: string;
  turn_key?: string | null;
  text?: string | null;
}

export interface PromptSuggestion {
  turnKey: string;
  text: string;
}

export interface PromptSuggestionBlockers {
  draftEmpty: boolean;
  hasAttachments: boolean;
  hasCapsules: boolean;
  hasReply: boolean;
  awaitingFirstRunChoice?: boolean;
  agentBusy: boolean;
  hasPendingPrompt: boolean;
  hasPluginError: boolean;
  pickerOpen: boolean;
  mentionPickerOpen: boolean;
  composing: boolean;
  voiceActive: boolean;
  isActive: boolean;
}

interface PromptSuggestionState {
  tabId: string;
  suggestion: PromptSuggestion | null;
  consumedTurnKeys: ReadonlySet<string>;
}

type PromptSuggestionAction =
  | { type: "reset"; tabId: string; consumedTurnKeys?: ReadonlySet<string> }
  | { type: "receive"; payload: PromptSuggestionPayload | null | undefined }
  | { type: "consume"; turnKey?: string };

const MAX_CONSUMED_TURN_KEYS = 64;
const MAX_CACHED_TABS = 128;

const consumedCacheByTab = new Map<string, Set<string>>();

export function readConsumedTurnKeys(tabId: string): Set<string> {
  return new Set(consumedCacheByTab.get(tabId));
}

export function recordConsumedTurnKey(tabId: string, turnKey: string): void {
  if (!tabId || !turnKey) return;
  let keys = consumedCacheByTab.get(tabId);
  if (!keys) {
    if (consumedCacheByTab.size >= MAX_CACHED_TABS) {
      const oldest = consumedCacheByTab.keys().next().value;
      if (oldest !== undefined) consumedCacheByTab.delete(oldest);
    }
    keys = new Set<string>();
    consumedCacheByTab.set(tabId, keys);
  }
  keys.delete(turnKey);
  keys.add(turnKey);
  while (keys.size > MAX_CONSUMED_TURN_KEYS) {
    const oldest = keys.values().next().value;
    if (oldest === undefined) break;
    keys.delete(oldest);
  }
}

export function clearConsumedTurnKeysCache(): void {
  consumedCacheByTab.clear();
}

export function normalizePromptSuggestion(
  payload: PromptSuggestionPayload | null | undefined,
): PromptSuggestion | null {
  if (!payload || typeof payload.text !== "string") return null;
  if (payload.text.trim().length === 0) return null;
  const rawKey = typeof payload.turn_key === "string" ? payload.turn_key.trim() : "";
  const turnKey = rawKey.length > 0 ? rawKey : `text:${payload.text}`;
  return { turnKey, text: payload.text };
}

export function formatPromptSuggestionFirstLine(text: string): string {
  const lines = text.split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex === -1) return "";
  const first = lines[firstIndex].trim();
  const hasMoreLines = lines.slice(firstIndex + 1).some((line) => line.trim().length > 0);
  if (!hasMoreLines) return first;
  return first.endsWith("…") || first.endsWith("...") ? first : `${first}…`;
}

export function createPromptSuggestionState(
  tabId: string,
  consumedTurnKeys: ReadonlySet<string> = new Set(),
): PromptSuggestionState {
  return {
    tabId,
    suggestion: null,
    consumedTurnKeys: new Set(consumedTurnKeys),
  };
}

function withConsumedKey(
  consumedTurnKeys: ReadonlySet<string>,
  turnKey: string,
): Set<string> {
  const next = new Set(consumedTurnKeys);
  next.delete(turnKey);
  next.add(turnKey);
  while (next.size > MAX_CONSUMED_TURN_KEYS) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

export function promptSuggestionReducer(
  state: PromptSuggestionState,
  action: PromptSuggestionAction,
): PromptSuggestionState {
  switch (action.type) {
    case "reset": {
      const nextKeys = action.consumedTurnKeys ?? new Set<string>();
      if (
        state.tabId === action.tabId
        && state.suggestion === null
        && state.consumedTurnKeys.size === nextKeys.size
        && [...nextKeys].every((key) => state.consumedTurnKeys.has(key))
      ) {
        return state;
      }
      return createPromptSuggestionState(action.tabId, nextKeys);
    }
    case "receive": {
      const suggestion = normalizePromptSuggestion(action.payload);
      if (
        state.suggestion?.turnKey === suggestion?.turnKey
        && state.suggestion?.text === suggestion?.text
      ) {
        return state;
      }
      return { ...state, suggestion };
    }
    case "consume": {
      const turnKey = action.turnKey ?? state.suggestion?.turnKey;
      if (!turnKey) return state;
      const alreadyConsumed = state.consumedTurnKeys.has(turnKey);
      const nextSuggestion = state.suggestion?.turnKey === turnKey ? null : state.suggestion;
      if (alreadyConsumed && nextSuggestion === state.suggestion) return state;
      return {
        ...state,
        suggestion: nextSuggestion,
        consumedTurnKeys: withConsumedKey(state.consumedTurnKeys, turnKey),
      };
    }
  }
}

function hasPromptSuggestionBlocker(blockers: PromptSuggestionBlockers): boolean {
  return !blockers.isActive
    || !blockers.draftEmpty
    || blockers.hasAttachments
    || blockers.hasCapsules
    || blockers.hasReply
    || blockers.awaitingFirstRunChoice === true
    || blockers.agentBusy
    || blockers.hasPendingPrompt
    || blockers.hasPluginError
    || blockers.pickerOpen
    || blockers.mentionPickerOpen
    || blockers.composing
    || blockers.voiceActive;
}

export function resolveOfferedPromptSuggestion(
  state: PromptSuggestionState,
  tabId: string,
  blockers: PromptSuggestionBlockers,
): PromptSuggestion | null {
  if (state.tabId !== tabId) return null;
  if (!state.suggestion) return null;
  if (state.consumedTurnKeys.has(state.suggestion.turnKey)) return null;
  if (hasPromptSuggestionBlocker(blockers)) return null;
  return state.suggestion;
}
