import { GitHubMark } from "../GitHubMark";
import { Bell, Bot, Braces, CalendarClock, CircleStop, Clock3, Cpu, FileInput, Flag, GitBranch, Globe, Hand, MessageSquareReply, Network, Play, Puzzle, Radio, Send, ShieldAlert, SquareTerminal, Workflow, Zap } from "lucide-react";
import type { ComponentType } from "react";
import type { BlueprintIrNode, BlueprintPluginNode } from "../../../lib/blueprintApi";
import { t, msg } from "../../../i18n";

export type NodeIcon = ComponentType<{ size?: number; className?: string }>;

export const blueprintNodeKinds = {
  trigger: { label: msg("Trigger"), width: 216, icon: Zap },
  source: { label: msg("Source"), width: 256, icon: Cpu },
  code: { label: msg("Code"), width: 272, icon: Braces },
  agent: { label: msg("Agent"), width: 272, icon: Bot },
  logic: { label: msg("Logic"), width: 248, icon: GitBranch },
  call: { label: msg("Sub-graph"), width: 272, icon: Network },
  plugin: { label: msg("Plugin"), width: 272, icon: Puzzle },
  action: { label: msg("Action"), width: 240, icon: Bell },
  result: { label: msg("Result"), width: 216, icon: Flag },
} as const;

export type BlueprintNodeType = keyof typeof blueprintNodeKinds;

export const blueprintTriggers = {
  schedule: { catalogType: "schedule", icon: Clock3 },
  event: { catalogType: "event", icon: Radio },
  manual: { catalogType: "input", icon: Hand },
  activated: { catalogType: "activated", icon: Workflow },
  webhook: { catalogType: "webhook", icon: Globe },
} as const;

export const blueprintSources = {
  probe: { catalogType: "probe", icon: SquareTerminal },
  terminal: { catalogType: "terminal", icon: SquareTerminal },
  observe: { catalogType: "observe", icon: Radio },
  input: { catalogType: "text_input", icon: FileInput },
} as const;

export const blueprintActions = {
  notify: { icon: Bell, label: msg("Notify owner") },
  send: { icon: Send, label: msg("Send to agent") },
  cron: { icon: CalendarClock, label: msg("Start cron job") },
  command: { icon: SquareTerminal, label: msg("Run command") },
  blueprint: { icon: Play, label: msg("Run Blueprint") },
  escalate: { icon: ShieldAlert, label: msg("Escalate") },
  respond_prompt: { icon: MessageSquareReply, label: msg("Answer prompt") },
  stop: { icon: CircleStop, label: msg("Stop Blueprint") },
} as const;

export const blueprintSteps = {
  http: { type: "source", icon: Globe, label: msg("HTTP health") },
  // i18n-ignore: proper brand name
  github: { type: "source", icon: GitHubMark, label: "GitHub" },
  agent: { type: "agent", icon: Bot, label: msg("Agent") },
  command: { type: "code", icon: SquareTerminal, label: msg("Command") },
  convert: { type: "code", icon: Workflow, label: msg("Convert") },
  ask: { type: "agent", icon: Bot, label: msg("Ask") },
  filter: { type: "logic", icon: GitBranch, label: msg("Filter") },
} as const;
export type BlueprintStepKind = keyof typeof blueprintSteps;

function own<T extends object>(table: T, key: string | undefined): T[keyof T] | undefined {
  return key !== undefined && Object.prototype.hasOwnProperty.call(table, key) ? table[key as keyof T] : undefined;
}

export interface IrNodeKind { type: BlueprintNodeType; icon: NodeIcon; label: string }

/** Classifies one Blueprint definition node by what it does, never by its id. */
export function irNodeKind(node: BlueprintIrNode, deterministicDecision: boolean): IrNodeKind {
  if (node.call) return { type: "call", icon: Network, label: t("Sub-graph") };
  if (node.code) return { type: "code", icon: Braces, label: node.code.lang === "ts" ? t("TypeScript") : node.code.lang.charAt(0).toUpperCase() + node.code.lang.slice(1) };
  if (node.run !== undefined) return { type: "code", icon: SquareTerminal, label: t("Command") };
  const step = own(blueprintSteps, node.uses);
  if (step) return node.uses === "ask" && deterministicDecision ? { type: "logic", icon: GitBranch, label: t("Classify") } : step;
  const source = own(blueprintSources, node.uses);
  if (source) return { type: "source", icon: source.icon, label: node.uses === "probe" ? t("Probe") : node.uses ?? t("Source") };
  const action = own(blueprintActions, node.uses);
  if (action) return { type: "action", icon: action.icon, label: action.label };
  return { type: "action", icon: Zap, label: node.uses ?? t("Step") };
}

export function triggerIcon(type: unknown): NodeIcon {
  if (type === "schedule") return blueprintTriggers.schedule.icon;
  if (type === "event") return blueprintTriggers.event.icon;
  if (type === "input") return blueprintTriggers.manual.icon;
  if (type === "webhook") return blueprintTriggers.webhook.icon;
  return Zap;
}

/** A node the payload marks as an installed plugin step; the plugin's name is its kind label. */
export function pluginNodeKind(descriptor: BlueprintPluginNode): IrNodeKind {
  return { type: "plugin", icon: Puzzle, label: descriptor.available && descriptor.plugin ? descriptor.plugin : t("Plugin") };
}

/** The payload's descriptor for a node's `uses`, if the payload marks it a plugin step. */
export function pluginDescriptor(node: BlueprintIrNode, nodes: Readonly<Record<string, BlueprintPluginNode>> | undefined): BlueprintPluginNode | undefined {
  return nodes ? own(nodes, node.uses) : undefined;
}
