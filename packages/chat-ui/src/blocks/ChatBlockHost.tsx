import React, { createContext, useContext, useMemo } from "react";
import { DS_KINDS, type DsKind, type QuotePreview } from "@codeterm/chat-core";
import type { LiveBindingSource } from "./liveBinding";
import type { ConnectBlockState } from "./connectBlockModel";
import type { PluginBlockState, PluginLifecycleKind } from "./pluginBlockModel";
import type { SettingBlockState, SettingValue } from "./settingBlockModel";
import type { AgentBlockState } from "./agentBlockModel";
import type { EntityCardState, EntityMember, EntityOpenTarget } from "./entityCardModel";
import type { EntityRef } from "../codeterm/entityMarkers";
import type { ChecklistBlockState } from "./checklistBlockModel";
import type { ChoiceBlockState } from "./choiceBlockModel";
import type { JobBlockState } from "./jobBlockModel";
import type { TasksBlockState } from "./tasksBlockModel";
import type { AppEmbedBlockHost } from "./AppEmbedBlock";
import type { CanonicalMentionKind } from "../codeterm/canonicalMentions";
import type { MediaInspectorTarget } from "./mediaInspector";

export interface ChatMentionValue {
  state?: "loading" | "closed" | "ambiguous";
  title: string;
  kind: CanonicalMentionKind;
  id: string;
  planId?: string;
  targetId?: string;
  teamId?: string | null;
  tabKind?: "agent" | "shell" | "browser" | "surface";
  providerId?: string | null;
  providerName?: string;
  role?: string;
  peerName?: string;
  workspaceName?: string;
  activity?: "working" | "waiting" | "error" | "idle";
}
export interface ChatMentionHost {
  binding: LiveBindingSource<ChatMentionValue | null>;
  open(key: string): void;
  renderAvatar?(value: ChatMentionValue): React.ReactNode;
}

/** Host services the plugin block reads and acts through; every mutation runs only from a user click. */
export interface PluginBlockHost {
  binding: LiveBindingSource<PluginBlockState>;
  run(pluginId: string, kind: PluginLifecycleKind): Promise<void>;
  openView(pluginId: string): void;
  openInPlugins(pluginId: string): void;
  renderIcon?(pluginId: string, size: number): React.ReactNode;
}

/** Messenger bridge services; connect and disconnect run only from a user click. */
export interface ConnectBlockHost {
  binding: LiveBindingSource<ConnectBlockState>;
  /** Saves a given token to the secret store first, then starts the bridge with it. */
  connect(bridgeId: string, token?: string): Promise<void>;
  disconnect(bridgeId: string): Promise<void>;
  openSettings(bridgeId: string): void;
}

/** One config value through the settings schema; `write` is the config set path and runs only from a user click. */
export interface SettingBlockHost {
  binding: LiveBindingSource<SettingBlockState>;
  write(key: string, value: SettingValue): Promise<void>;
  openSettings?(key: string): void;
}

/** Answers a choice for the chat that holds it; keyed by the message the block sits in. */
export interface ChoiceBlockHost {
  binding: LiveBindingSource<ChoiceBlockState | null>;
  /** Sends the label as the user's reply; resolves false when this message was already answered. */
  choose(messageId: string, label: string): Promise<boolean>;
}

/** Live agent tabs keyed by tab id or unique prefix. */
export interface AgentBlockHost {
  binding: LiveBindingSource<AgentBlockState>;
  open(tabRef: string): void;
  stop(tabRef: string): Promise<void>;
}

/** Teams, plans, workspaces and apps keyed by `entityKey`; Open runs the app's own navigation. */
export interface EntityCardHost {
  binding: LiveBindingSource<EntityCardState>;
  /** A rejection shows as the card's failure line. */
  open(key: string, target: EntityOpenTarget): void | Promise<void>;
  openMember(tabId: string): void;
  renderAvatar?(member: EntityMember): React.ReactNode;
  /** The machine a marker names when it gives none, from the chat it appears in. */
  scope?(entity: EntityRef, chatTabId: string | undefined): EntityRef;
}

/** Crons and Blueprints keyed by id or exact name; actions use the Jobs view's own commands. */
export interface JobBlockHost {
  binding: LiveBindingSource<JobBlockState>;
  open(jobRef: string): void;
  runNow(jobRef: string): Promise<void>;
  setPaused(jobRef: string, paused: boolean): Promise<void>;
  stop(jobRef: string): Promise<void>;
}

/** Checklists whose items tick from real state; `open` follows an item's deep link. */
export interface ChecklistBlockHost {
  binding: LiveBindingSource<ChecklistBlockState>;
  open(checklistId: string, itemId: string): void;
}

/** Plan tasks keyed by `tasksBlockKey`; rows come live from the plan. */
export interface TasksBlockHost {
  binding: LiveBindingSource<TasksBlockState>;
  openPlan(planId: string): void;
  openTask(planId: string, taskId: string): void;
}

export interface ChatCardMenuItem {
  label: string;
  ariaLabel?: string;
  icon?: React.ReactNode;
  /** Present for an on/off item such as Pin. */
  checked?: boolean;
  disabled?: boolean;
  title?: string;
  testId?: string;
  /** What the item does, so a card's menu and its message's menu merge without duplicates (see `mergeMessageMenu`). */
  kind?: MessageMenuKind;
  /** A pointer-only shortcut hint, such as Shift+click for Select. */
  hint?: React.ReactNode;
  onSelect(): void;
}

export type MessageMenuKind = "reply" | "open" | "copy" | "copy-markdown" | "ask" | "details" | "select" | "fork" | "revert" | "delete";

export interface ChatCardMenuSpec {
  label: string;
  items: readonly ChatCardMenuItem[];
  messageItems?: () => readonly ChatCardMenuItem[];
  marker?: import("../MessageMarker").MessageMarkerState;
}

export type ObservedDsKind = Exclude<DsKind, "audio" | "video" | "model3d" | "compare">;

/** Scope-wide services for chat blocks. Absent fields hide the matching control instead of faking it. */
export interface ChatBlockHost {
  interacted?(kind: ObservedDsKind, action: "open" | "submit"): void;
  openFileChange?(path: string, view: "diff" | "file", line?: number): void;
  mentionTabId?: string;
  mentions?: ChatMentionHost;
  /** Draws a card's overflow trigger and menu with the host's shared dropdown. */
  renderMenu?(menu: ChatCardMenuSpec): React.ReactNode;
  /** Adds the block to the tab composer as context; `text` is what the agent reads. */
  askAbout?(request: { title: string; text: string }): void;
  quotePreview?(reference: string): QuotePreview | undefined;
  activeQuestionIds?: ReadonlySet<string>;
  pin?(source: string): void;
  pinned?: LiveBindingSource<boolean>;
  plugins?: PluginBlockHost;
  connect?: ConnectBlockHost;
  settings?: SettingBlockHost;
  choice?: ChoiceBlockHost;
  agents?: AgentBlockHost;
  entities?: EntityCardHost;
  jobs?: JobBlockHost;
  checklists?: ChecklistBlockHost;
  tasks?: TasksBlockHost;
  appEmbed?: AppEmbedBlockHost;
  renderAppearance?(id: string, machine: string): React.ReactNode;
  pick?(value: string, context?: { label?: string; source?: string }): Promise<void> | void;
  inspectMedia?(target: MediaInspectorTarget): void;
}

const MEDIA_INTERACTION_KINDS = new Set<string>(["audio", "video", "model3d", "compare"]);

export function observeBlockInteraction(host: ChatBlockHost, kind: string, action: "open" | "submit") {
  if (!(DS_KINDS as readonly string[]).includes(kind) || MEDIA_INTERACTION_KINDS.has(kind)) return;
  try { host.interacted?.(kind as ObservedDsKind, action); } catch { /* Observation cannot change an action. */ }
}

const ChatBlockHostContext = createContext<ChatBlockHost>({});

/** Nested providers merge: a tab scope adds Ask and Pin on top of the app-wide data services. */
export function ChatBlockHostProvider({ value, children }: { value: ChatBlockHost; children: React.ReactNode }) {
  const parent = useContext(ChatBlockHostContext);
  const merged = useMemo(
    () => ({ ...parent, ...Object.fromEntries(Object.entries(value).filter(([, service]) => service !== undefined)) }),
    [parent, value],
  );
  return <ChatBlockHostContext.Provider value={merged}>{children}</ChatBlockHostContext.Provider>;
}

export function useChatBlockHost(): ChatBlockHost {
  return useContext(ChatBlockHostContext);
}

const ChatBlockMessageContext = createContext<string | null>(null);

/** Names the chat message a block renders in, so one-shot blocks like a choice bind to that message. */
export function ChatBlockMessageProvider({ messageId, children }: { messageId: string; children: React.ReactNode }) {
  return <ChatBlockMessageContext.Provider value={messageId}>{children}</ChatBlockMessageContext.Provider>;
}

export function useChatBlockMessageId(): string | null {
  return useContext(ChatBlockMessageContext);
}
