import React from "react";
import { FloatingTooltip } from "../FloatingTooltip";
import { AppWindow, ClipboardList, FileText, FolderKanban, ListChecks, Terminal, Users, Workflow, type LucideIcon } from "lucide-react";
import { ParticipantMentionChip, type ParticipantMentionProps } from "./ParticipantMentionChip";

export const REFERENCE_ICON: Record<"tab" | "blueprint" | "plan" | "task" | "section" | "team" | "workspace" | "app", LucideIcon> = {
  tab: Terminal, blueprint: Workflow, plan: ClipboardList, task: ListChecks, section: FileText,
  team: Users, workspace: FolderKanban, app: AppWindow,
};

export const TASK_CHIP_TITLE_CHARS = 30;

/** A task label reads "KEY title"; the key shows once even when the title already repeats it. */
export function splitTaskLabel(label: string): { key: string; title: string } {
  const [key = "", ...rest] = label.trim().split(/\s+/);
  while (rest[0] === key) rest.shift();
  return { key, title: rest.join(" ") };
}

export function truncateChipTitle(title: string, max = TASK_CHIP_TITLE_CHARS): string {
  return title.length <= max ? title : `${title.slice(0, max - 1).trimEnd()}…`;
}

export function ReferenceChip({ kind, label, fullRef, status, disabled, onOpen, planId, targetId, state, presentation, participant }: {
  kind: "tab" | "blueprint" | "plan" | "task" | "section" | "team" | "workspace" | "app";
  label: string;
  fullRef: string;
  status?: string;
  disabled: boolean;
  onOpen?: () => void;
  planId?: string;
  targetId?: string;
  state?: string;
  presentation?: "reference" | "mention";
  participant?: ParticipantMentionProps["participant"];
}): React.ReactElement {
  if (presentation === "mention" && kind === "tab") return <ParticipantMentionChip label={label} fullRef={fullRef}
    state={state} disabled={disabled} onOpen={onOpen} participant={participant} />;
  const Icon = REFERENCE_ICON[kind];
  const task = kind === "task" ? splitTaskLabel(label) : null;
  const full = task ? [task.key, task.title].filter(Boolean).join(" ") : label;
  return <FloatingTooltip focusable={false} className="inline-flex max-w-full align-baseline"
    tooltipStyle={{ width: "max-content", maxWidth: "min(22rem, calc(100vw - 24px))" }}
    content={full}>
    <button type="button" data-testid={`chat-${kind}-link`} data-ref-kind={kind} data-ref-state={state ?? "resolved"}
    data-target-id={targetId} data-plan-id={planId} disabled={disabled}
    aria-label={`${kind[0].toUpperCase() + kind.slice(1)} ${full}${status ? ` (${status})` : ""}. ${fullRef}`}
    onClick={(event) => { event.stopPropagation(); if (!disabled) onOpen?.(); }}
    onContextMenu={(event) => { event.preventDefault(); void navigator.clipboard.writeText(fullRef); }}
    className="inline-flex max-w-full items-baseline gap-1 rounded px-1 py-0.5 align-baseline font-mono text-[0.92em] font-normal whitespace-nowrap text-start transition-colors hover:brightness-110"
    style={{ color: disabled ? "var(--ct-muted-fg, #8b949e)" : "var(--ct-accent, #6ea8fe)" }}>
    <Icon size={12} strokeWidth={2} className="shrink-0 self-center" />
    {task
      ? <>
        <span className="shrink-0">{task.key}</span>
        {task.title && <span className="min-w-0 max-w-[28ch] truncate">{truncateChipTitle(task.title)}</span>}
      </>
      : <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{label}</span>}
    {status && status !== "Workspace unavailable" && <span className="shrink-0 text-[0.82em] opacity-70">({status})</span>}
  </button></FloatingTooltip>;
}
