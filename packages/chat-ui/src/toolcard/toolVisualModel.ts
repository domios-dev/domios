import { toolCommand, type ToolEvent, t, msg } from "@codeterm/chat-core";
import type { CodetermInvocation } from "../codeterm/recognize";
import { commandShape } from "../codeterm/commandShape";
import { isHelp } from "../codeterm/templates";
import { toolKindVisual, toolTones } from "./toolKindVisual";
import {
  Activity, Bot, BookOpen, Brain, CalendarClock, CheckCircle2, LogOut, Bell, Check, CircleX, LoaderCircle, Minus, TriangleAlert, Clock3, Coffee,
  FilePenLine, FilePlus2, FileText, FolderKanban, GitBranch, Grid3X3, History,
  Link2, ListChecks, ListTree, Map, MessageSquareText, MousePointer2, Network, Play,
  Puzzle, RadioTower, ScrollText, Search, Send, Sparkles, SquarePlus, Sunrise, Terminal, Users,
} from "lucide-react";
import type { ToolKindVisual } from "./toolKindVisual";

const ACTION_VISUALS: Record<string, ToolKindVisual> = {
  "plan create": { glyph: Map, color: toolTones.info, label: msg("plan") },
  "tab get-text": { glyph: ScrollText, color: toolTones.info, label: msg("tab output") },
  "tab new": { glyph: SquarePlus, color: toolTones.info, label: msg("new tab") },
  "tab list": { glyph: ListTree, color: toolTones.info, label: msg("tab list") },
  "tab focus": { glyph: MousePointer2, color: toolTones.info, label: msg("focus tab") },
  "tab exec": { glyph: Play, color: toolTones.success, label: msg("tab exec") },
  "tab close": { glyph: LogOut, color: toolTones.info, label: msg("close tab") },
  "tab search": { glyph: Search, color: toolTones.info, label: msg("tab search") },
  "tab status": { glyph: Activity, color: toolTones.success, label: msg("tab status") },
  "workspace focus": { glyph: FolderKanban, color: toolTones.info, label: msg("workspace") },
  "plan goal set": { glyph: GitBranch, color: toolTones.info, label: msg("goal") },
  "plan section add": { glyph: FilePlus2, color: toolTones.info, label: msg("section") },
  "plan section update": { glyph: FilePenLine, color: toolTones.info, label: msg("section edit") },
  "plan task add": { glyph: ListChecks, color: toolTones.info, label: msg("plan task") },
  "plan task update": { glyph: FilePenLine, color: toolTones.info, label: msg("task edit") },
  "plan task close": { glyph: ListChecks, color: toolTones.success, label: msg("close task") },
  "plan retrospective": { glyph: History, color: toolTones.info, label: msg("retrospective") },
  "plan record": { glyph: MessageSquareText, color: toolTones.info, label: msg("decision") },
  "plan skill new": { glyph: Sparkles, color: toolTones.info, label: msg("skill") },
  "plan state": { glyph: Activity, color: toolTones.success, label: msg("state") },
  "spec create": { glyph: FilePlus2, color: toolTones.info, label: msg("spec") },
  "spec section add": { glyph: FileText, color: toolTones.info, label: msg("spec section") },
  "spec link add": { glyph: Link2, color: toolTones.info, label: msg("spec link") },
  "agent spawn": { glyph: Bot, color: toolTones.info, label: msg("spawn") },
  "orchestrator status": { glyph: Users, color: toolTones.info, label: msg("agents") },
  "agent report": { glyph: MessageSquareText, color: toolTones.info, label: msg("report") },
  "mesh peers": { glyph: Network, color: toolTones.info, label: msg("peers") },
  "mem save": { glyph: Brain, color: toolTones.warning, label: msg("mem save") },
  "mem search": { glyph: Search, color: toolTones.warning, label: msg("mem search") },
  "mem wake-up": { glyph: Sunrise, color: toolTones.warning, label: msg("wake-up") },
  "mem get": { glyph: BookOpen, color: toolTones.warning, label: msg("mem get") },
  "cron create": { glyph: Clock3, color: toolTones.info, label: msg("cron") },
  "cron list": { glyph: CalendarClock, color: toolTones.info, label: msg("crons") },
  "keepawake start": { glyph: Coffee, color: toolTones.success, label: msg("keepawake") },
  "keepawake status": { glyph: Coffee, color: toolTones.success, label: msg("status") },
  docs: { glyph: BookOpen, color: toolTones.muted, label: msg("docs") },
  "plugin list": { glyph: Puzzle, color: toolTones.warning, label: msg("plugins") },
  "plan approve": { glyph: CheckCircle2, color: toolTones.success, label: msg("approved") },
};

export function actionVisual(invocation: CodetermInvocation): ToolKindVisual {
  const { path } = invocation;
  const command = path.join(" ");
  if (isHelp(invocation)) {
    return { glyph: BookOpen, color: toolTones.muted, label: msg("help") };
  }
  if (command === "send" && typeof invocation.flags.mesh === "string") {
    return { glyph: RadioTower, color: toolTones.info, label: msg("mesh send") };
  }
  if (ACTION_VISUALS[command]) return ACTION_VISUALS[command];
  const family = path[0];
  if (family === "notify") return { glyph: Bell, color: toolTones.info, label: msg("notify") };
  if (family === "send") return { glyph: Send, color: toolTones.info, label: msg("send") };
  if (family === "plan") return { glyph: Map, color: toolTones.info, label: msg("plan") };
  if (family === "spec") return { glyph: FileText, color: toolTones.info, label: msg("spec") };
  if (family === "agent") return { glyph: Bot, color: toolTones.info, label: msg("agent") };
  if (family === "mem") return { glyph: Brain, color: toolTones.warning, label: msg("mem") };
  if (family === "mesh") return { glyph: Network, color: toolTones.info, label: msg("mesh") };
  if (family === "tab") return { glyph: Grid3X3, color: toolTones.info, label: path.join(" ") };
  if (family === "workspace") return { glyph: Grid3X3, color: toolTones.muted, label: msg("workspace") };
  if (family === "cron" || family === "keepawake") return { glyph: Clock3, color: toolTones.info, label: family };
  if (family === "docs") return { glyph: BookOpen, color: toolTones.muted, label: msg("docs") };
  if (family === "plugin") return { glyph: Puzzle, color: toolTones.warning, label: msg("plugin") };
  return { glyph: Terminal, color: toolTones.info, label: msg("codeterm") };
}

export const toolOutcomeVisual: Record<ToolEvent["status"], ToolKindVisual> = {
  success: { glyph: Check, color: toolTones.success, label: msg("success") },
  error: { glyph: CircleX, color: toolTones.danger, label: msg("error") },
  pending: { glyph: LoaderCircle, color: toolTones.info, label: msg("pending") },
  unresolved: { glyph: Minus, color: toolTones.muted, label: msg("no result") },
  interrupted: { glyph: TriangleAlert, color: toolTones.warning, label: msg("interrupted") },
};

export function toolEventVisual(event: ToolEvent): ToolKindVisual {
  // Persisted tool events can contain kinds outside the current display vocabulary.
  const kind: string = event.kind;
  let visual = Object.prototype.hasOwnProperty.call(toolKindVisual, kind)
    ? toolKindVisual[event.kind]
    : kind === "execute" ? toolKindVisual.command : toolKindVisual.generic;
  if (event.kind === "command" || event.kind === "codeterm") {
    const command = toolCommand(event);
    const shape = commandShape(command.command, command.argv);
    if (shape.kind === "codeterm") visual = actionVisual(shape.invocation);
    else if (shape.kind === "read" || shape.kind === "search") visual = toolKindVisual[shape.kind];
  }
  return toolVisualForOutcome(visual, event.status);
}

export function toolVisualForOutcome(visual: ToolKindVisual, status: ToolEvent["status"]): ToolKindVisual {
  return status === "error" || status === "interrupted" || status === "unresolved"
    ? { ...visual, color: toolOutcomeVisual[status].color }
    : visual;
}

export function toolStepVisual(event: ToolEvent): ToolKindVisual {
  const kind = toolEventVisual(event);
  const outcome = toolOutcomeVisual[event.status];
  return { ...(event.status === "success" ? kind : outcome), label: `${t(kind.label)}, ${t(outcome.label)}` };
}
