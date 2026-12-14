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

export function compactTarget(tab: Tab, descriptor: ProviderDescriptor | null | undefined): CompactTarget | null {
  const threadId = tab.agent_session_id;
  const bindingNonce = tab.session_binding_nonce;
  if (!threadId || !bindingNonce || tab.reported_session_binding_nonce !== bindingNonce) return null;
  const isAgentRuntime = tab.backing?.kind === "chat_backend"
    && (Boolean(tab.agent_runtime_state) || Boolean(descriptor?.agent_runtime));
  if (isAgentRuntime) {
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

/** Allows one action the provider's automatic review blocked; the host marks row `messageId`, and `approval` goes back to the provider unchanged. */
export function approveDeniedAction(tabId: string, target: { threadId: string; bindingNonce: string; epoch: number }, messageId: string, approval: unknown): Promise<unknown> {
  return invoke("agent_runtime_controls", { tabId, request: { action: "approveDenied", ...target, messageId, approval } });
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
  if (!tab || tab.backing?.kind !== "chat_backend" || !compactTarget(tab, descriptor)) return base;
  const command = runtimeCompactCommand(tab, descriptor);
  if (!command || base.some((entry) => entry.name.toLowerCase() === command.toLowerCase())) return base;
  return [...base, { name: command, description: "Compact the conversation context" }];
}

export type ComposerCompactResolution =
  | { kind: "none" }
  | { kind: "compact"; target: CompactTarget }
  | { kind: "refused"; reason: string };

export function resolveComposerCompactCommand(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
  draft: { text: string; hasAttachments: boolean; hasReply: boolean },
): ComposerCompactResolution {
  if (draft.hasAttachments || draft.hasReply) return { kind: "none" };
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

export type ComposerCommandResolution =
  | { kind: "none" }
  | { kind: "run"; run: () => Promise<unknown> }
  | { kind: "refused"; reason: string };

/** A draft the host carries out itself instead of sending it as a message. */
export function resolveComposerCommand(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
  draft: { text: string; hasAttachments: boolean; hasReply: boolean },
): ComposerCommandResolution {
  const compact = resolveComposerCompactCommand(tab, descriptor, draft);
  if (compact.kind === "refused") return compact;
  if (compact.kind === "compact") return { kind: "run", run: () => compactRuntime(tab!.id, compact.target) };
  const review = /^\s*\/review(?:\s+([\s\S]*))?$/i.exec(draft.text);
  const methods = descriptor?.agent_runtime?.requestMethods as Record<string, readonly string[]> | undefined;
  if (!tab || !review || tab.backing?.kind !== "chat_backend" || !methods?.control?.includes("review/start")) return { kind: "none" };
  if (draft.hasAttachments || draft.hasReply) return { kind: "refused", reason: "Send /review without attachments or a quote." };
  const { agent_session_id: threadId, session_binding_nonce: bindingNonce, agent_runtime_state: state } = tab;
  if (!threadId || !bindingNonce || tab.reported_session_binding_nonce !== bindingNonce || state?.state !== "loaded")
    return { kind: "refused", reason: "The agent is still starting. Send /review again in a moment." };
  if (tab.agent_state?.state === "working" || tab.agent_state?.state === "question")
    return { kind: "refused", reason: "The agent is still working. Wait until it finishes or stop it, then send /review again." };
  const request = { action: "review", threadId, bindingNonce, epoch: state.epoch, argument: review[1]?.trim() ?? "" };
  return { kind: "run", run: () => invoke("agent_runtime_controls", { tabId: tab.id, request }) };
}

/** The owner's live answer to this tab's permission requests; applies without a restart. */
export function setHostApprovals(tabId: string, allowAll: boolean): Promise<unknown> {
  return invoke("agent_runtime_host_approvals", { tabId, request: { allowAll } });
}

/** Sets one declared control (or the session mode) through the runtime controls API. */
export function selectRuntimeControl(tabId: string, target: RuntimeControlTarget, id: string, value: string, mode = false): Promise<unknown> {
  return invoke("agent_runtime_controls", { tabId, request: { threadId: target.threadId, bindingNonce: target.bindingNonce, epoch: target.epoch, id, value, mode } });
}
