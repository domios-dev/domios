import type { RuntimeConfigOption, RuntimeSettings } from "@codeterm/plugin-sdk";
import { invoke } from "./bridge";
import type { SlashCommandSuggestion } from "./slashCommands";
import type { Tab, ProviderDescriptor } from "./types";

export type PickerControl = "model" | "effort";

const CATEGORY: Record<string, PickerControl> = { model: "model", thought_level: "effort" };

export function pickerControlOf(option: RuntimeConfigOption): PickerControl | undefined {
  return option.category ? CATEGORY[option.category] : undefined;
}

export function pickerControls(controls: RuntimeSettings | undefined): { model?: RuntimeConfigOption; effort?: RuntimeConfigOption } {
  const owned: { model?: RuntimeConfigOption; effort?: RuntimeConfigOption } = {};
  for (const option of controls?.configOptions ?? []) {
    const kind = pickerControlOf(option);
    if (kind && !owned[kind] && option.options.length) owned[kind] = option;
  }
  return owned;
}

export interface RuntimeControlTarget {
  threadId?: string | null;
  bindingNonce?: string | null;
  epoch?: number;
}

export interface CompactTarget {
  threadId: string;
  bindingNonce: string;
  epoch?: number;
}

function isRuntimeChat(tab: Tab, descriptor: ProviderDescriptor | null | undefined): boolean {
  return tab.backing?.kind === "chat_backend" && Boolean(tab.agent_runtime_state || descriptor?.agent_runtime);
}

/** `/clear` may name the conversation it starts. An agent's own `/new` or `/reset` command stays its own. */
function clearsConversation(tab: Tab, descriptor: ProviderDescriptor | null | undefined, text: string): boolean {
  const name = /^\s*\/(clear|new|reset)(?:\s|$)/i.exec(text)?.[1].toLowerCase();
  if (!name || !isRuntimeChat(tab, descriptor)) return false;
  return name === "clear" || !tab.agent_runtime_state?.controls?.commands?.some((command) => command.name === name);
}

export function clearConversation(tabId: string): Promise<unknown> {
  return invoke("agent_runtime_controls", { tabId, request: { action: "clear" } });
}

export function compactTarget(tab: Tab, descriptor: ProviderDescriptor | null | undefined): CompactTarget | null {
  const threadId = tab.agent_session_id;
  const bindingNonce = tab.session_binding_nonce;
  if (!threadId || !bindingNonce || tab.reported_session_binding_nonce !== bindingNonce) return null;
  if (isRuntimeChat(tab, descriptor)) {
    const state = tab.agent_runtime_state;
    const caps = state?.sessionCapabilities;
    const available = caps?.compact || caps?.compactCommand && state?.controls?.commands?.some(command => command.name === caps.compactCommand);
    if (state?.state !== "loaded" || !available) return null;
    return { threadId, bindingNonce, epoch: state.epoch };
  }
  return descriptor?.compact_command?.trim() ? { threadId, bindingNonce } : null;
}

export function compactRuntime(tabId: string, target: CompactTarget): Promise<unknown> {
  return invoke("agent_runtime_controls", { tabId, request: { action: "compact", ...target, operationId: crypto.randomUUID() } });
}

/** Allows one action the provider's automatic review blocked; `approval` goes back to the provider unchanged. */
export function approveDeniedAction(tabId: string, target: { threadId: string; bindingNonce: string; epoch: number }, approval: unknown): Promise<unknown> {
  return invoke("agent_runtime_controls", { tabId, request: { action: "approveDenied", ...target, approval } });
}

function normalizeSlashCommand(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function runtimeCompactCommand(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
): string | null {
  if (!tab || tab.backing?.kind !== "chat_backend") return null;
  const declared = normalizeSlashCommand(descriptor?.compact_command);
  if (declared) return declared;
  const caps = tab.agent_runtime_state?.sessionCapabilities;
  const advertised = normalizeSlashCommand(caps?.compactCommand);
  if (advertised) return advertised;
  return caps?.compact ? "/compact" : null;
}

export function runtimeSlashCommands(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
  base: SlashCommandSuggestion[],
): SlashCommandSuggestion[] {
  if (tab && clearsConversation(tab, descriptor, "/clear") && !base.some((entry) => entry.name.toLowerCase() === "/clear")) {
    base = [...base, { name: "/clear", description: "Start a fresh conversation" }];
  }
  if (!tab || tab.backing?.kind !== "chat_backend" || !compactTarget(tab, descriptor)) return base;
  const command = runtimeCompactCommand(tab, descriptor);
  if (!command || base.some((entry) => entry.name.toLowerCase() === command.toLowerCase())) return base;
  return [...base, { name: command, description: "Compact the conversation context" }];
}

export type ComposerCompactResolution =
  | { kind: "none" }
  | { kind: "clear" }
  | { kind: "compact"; target: CompactTarget }
  | { kind: "refused"; reason: string };

export function resolveComposerCompactCommand(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
  draft: { text: string; hasAttachments: boolean; hasReply: boolean },
): ComposerCompactResolution {
  if (draft.hasAttachments || draft.hasReply) return { kind: "none" };
  if (tab && clearsConversation(tab, descriptor, draft.text)) return { kind: "clear" };
  const command = runtimeCompactCommand(tab, descriptor);
  if (!command || draft.text.trim().toLowerCase() !== command.toLowerCase()) return { kind: "none" };
  if (tab?.agent_state?.phase === "compacting") {
    return { kind: "refused", reason: "Context compaction is already in progress." };
  }
  const target = tab ? compactTarget(tab, descriptor) : null;
  if (target) return { kind: "compact", target };
  const ready = Boolean(
    tab?.agent_session_id
    && tab?.session_binding_nonce
    && tab?.reported_session_binding_nonce === tab?.session_binding_nonce
    && tab?.agent_runtime_state?.state === "loaded",
  );
  return {
    kind: "refused",
    reason: ready
      ? "Native context compaction is unsupported by this runtime."
      : "Runtime session is not ready for compaction.",
  };
}

/** The owner's live answer to this tab's permission requests; applies without a restart. */
export function setHostApprovals(tabId: string, allowAll: boolean): Promise<unknown> {
  return invoke("agent_runtime_host_approvals", { tabId, request: { allowAll } });
}

/** Sets one declared control (or the session mode) through the runtime controls API. */
export function selectRuntimeControl(tabId: string, target: RuntimeControlTarget, id: string, value: string, mode = false): Promise<unknown> {
  return invoke("agent_runtime_controls", { tabId, request: { threadId: target.threadId, bindingNonce: target.bindingNonce, epoch: target.epoch, id, value, mode } });
}
