import { t, tp, type ToolEvent } from "@codeterm/chat-core";
import { FileCode, Terminal } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { type CommandRow } from "../codeterm/commandShape";
import { describeAction } from "../codeterm/templates";
import { usePluginNameResolver } from "../codeterm/PluginNames";
import type { PluginNameResolver } from "../codeterm/pluginAction";
import { actionVisual, toolOutcomeVisual } from "./toolVisualModel";
import { toolKindVisual, type ToolKindVisual } from "./toolKindVisual";
import { effectiveToolStatus } from "./ToolOutcomeFacts";
import { MotionSpinner } from "../motion/MotionSpinner";
import { MessageMarkerGlyph } from "../MessageMarker";

export const COMMAND_TREE_CAP = 3;

const OPEN_SEGMENT_BY_CALL = new Map<string, number>();

/** One inline line under a call: a chain segment, a diff hunk, its first output line, or an assigned variable. */
export interface Branch {
  kind: "segment" | "hunk" | "output" | "assignment";
  lead: string;
  object?: string;
  glyph?: ToolKindVisual["glyph"];
  color?: string;
  iconColor?: string;
  role?: CommandRow["role"];
  dim?: boolean;
  marker?: string;
  status?: ToolEvent["status"];
  rowStatus?: ToolEvent["status"];
}

export function commandCallKey(event: ToolEvent): string {
  return `${event.message.sourceSessionId ?? ""}:${event.toolId?.trim() || event.id}`;
}

export function openSegmentOf(callKey: string): number | null {
  return OPEN_SEGMENT_BY_CALL.get(callKey) ?? null;
}

export function rememberOpenSegment(callKey: string, index: number | null): void {
  if (index == null) OPEN_SEGMENT_BY_CALL.delete(callKey);
  else OPEN_SEGMENT_BY_CALL.set(callKey, index);
}

function lineLabel(count: number): string {
  return tp("{count} line", "{count} lines", count);
}

function segmentBranch(row: CommandRow, resolvePlugin: PluginNameResolver | undefined, firstOfMember: boolean): Branch {
  const rowStatus = row.event ? effectiveToolStatus(row.event) : undefined;
  const status = firstOfMember ? rowStatus : undefined;
  const meta = {
    ...(status ? { status } : {}),
    ...(rowStatus ? { rowStatus } : {}),
  };
  if (row.role === "codeterm") {
    const { lead, object } = describeAction(row.invocation, undefined, undefined, undefined, resolvePlugin);
    const visual = actionVisual(row.invocation);
    return { kind: "segment", role: row.role, glyph: visual.glyph, color: visual.color, iconColor: visual.color, lead, object, ...meta };
  }
  if (row.role === "script") {
    const { language, lineCount } = row.script;
    return { kind: "segment", role: row.role, glyph: FileCode, color: "var(--ct-cyan)", lead: language, object: lineLabel(lineCount), ...meta };
  }
  return {
    kind: "segment", role: row.role, glyph: Terminal, color: toolKindVisual.command.color, lead: row.segment.text, ...meta,
  };
}

export const LINE_CLASS = "ct-chat-child-row flex w-full min-w-0 flex-nowrap items-center gap-2 whitespace-nowrap rounded text-left leading-5 hover:bg-[var(--ct-surface)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]";
const QUIET = "var(--ct-muted-fg)";

/** Compact inline branches under a call, capped with "+N more"; at most one detail opens inline. */
export function BranchList({ branches, cap, openIndex, onBranch, renderDetail, label, quiet = false, onExpand }: {
  branches: Branch[];
  cap?: number;
  openIndex: number | null;
  onBranch: (index: number) => void;
  renderDetail?: (index: number) => ReactNode;
  label: string;
  quiet?: boolean;
  onExpand?: () => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const limit = showAll ? undefined : cap;
  const visible = limit != null && branches.length > limit ? limit : branches.length;
  const hidden = branches.length - visible;
  const branchColor = { color: QUIET, opacity: 0.6 };

  return (
    <ol data-testid="chat-command-tree" aria-label={label} className="ct-chat-child-list m-0 min-w-0 list-none font-mono text-[11.5px]">
      {branches.slice(0, visible).map((branch, index) => {
        const open = renderDetail != null && openIndex === index;
        const Glyph = branch.glyph;
        const name = branch.object ? `${branch.lead.replace(/\s+/g, " ").trim()} ${branch.object}` : branch.lead;
        const statusOutcome = branch.status ? toolOutcomeVisual[branch.status] : undefined;
        const StatusIcon = statusOutcome?.glyph;
        return (
          <li key={index} data-testid="chat-command-tree-line" data-branch-kind={branch.kind} data-row-role={branch.role} data-row-status={branch.rowStatus} className="min-w-0">
            <button
              type="button"
              aria-expanded={renderDetail ? open : undefined}
              aria-label={open ? t("Hide {name}", { name }) : t("Show {name}", { name })}
              onClick={() => onBranch(index)}
              className={LINE_CLASS}
            >
              <span aria-hidden="true" className="ct-chat-child-rail" style={branchColor}>{index === branches.length - 1 ? "└" : "├"}</span>
              {Glyph && <Glyph aria-hidden="true" size={16} className="shrink-0" style={{ color: branch.iconColor ?? branch.color }} />}
              <span
                data-testid="chat-command-tree-lead"
                className="min-w-0 truncate"
                style={{ color: quiet ? QUIET : branch.color ?? QUIET }}
              >
                {branch.lead.replace(/\s+/g, " ").trim()}
              </span>
              {branch.object && (
                <span data-testid="chat-command-tree-object" className="min-w-0 truncate" style={{ color: quiet || branch.dim ? QUIET : "var(--ct-fg)" }}>{branch.object}</span>
              )}
              {branch.marker && (
                <span data-testid="chat-command-tree-marker" className="shrink-0 text-[10px]" style={{ color: "var(--ct-red)", opacity: 0.75 }}>{branch.marker}</span>
              )}
              {statusOutcome && StatusIcon && (
                <span
                  data-testid="chat-command-tree-status"
                  aria-label={t(statusOutcome.label)}
                  className={branch.status === "success" ? "sr-only" : "ml-auto flex shrink-0 items-center"}
                >
                  {branch.status !== "success" && (branch.status === "error" ? <MessageMarkerGlyph marker={{ state: "failed", label: t(statusOutcome.label) }} /> : branch.status === "pending" ? (
                    <MotionSpinner size={11} style={{ color: "var(--ct-muted-fg)" }} />
                  ) : (
                    <StatusIcon
                      aria-hidden="true"
                      size={11}
                      className="shrink-0"
                      style={{ color: statusOutcome.color }}
                    />
                  ))}
                </span>
              )}
            </button>
            {open && <div data-testid="chat-command-tree-detail" className="mb-1 ml-6 mt-0.5 min-w-0">{renderDetail?.(index)}</div>}
          </li>
        );
      })}
      {hidden > 0 && (
        <li className="min-w-0">
          <button
            type="button"
            data-testid="chat-command-tree-more"
            aria-label={tp("Show all {count} remaining step", "Show all {count} remaining steps", hidden)}
            onClick={() => onExpand ? onExpand() : setShowAll(true)}
            className={LINE_CLASS}
            style={{ color: QUIET }}
          >
            <span aria-hidden="true" className="ct-chat-child-rail" style={branchColor}>└</span>
            <span>{tp("Show all {count} remaining step", "Show all {count} remaining steps", hidden)}</span>
          </button>
        </li>
      )}
    </ol>
  );
}

/** One compact tree line per shell segment of a chained call. */
export function CommandTree({ rows, cap, openIndex, onLine, renderDetail, label, quiet = false, onExpand }: {
  rows: CommandRow[];
  cap?: number;
  openIndex: number | null;
  onLine: (index: number) => void;
  renderDetail?: (index: number) => ReactNode;
  label?: string;
  quiet?: boolean;
  onExpand?: () => void;
}) {
  const resolvePlugin = usePluginNameResolver();
  const branches = useMemo(() => {
    const seenMembers = new Set<ToolEvent>();
    return rows.map((row) => {
      const firstOfMember = row.event != null && !seenMembers.has(row.event);
      if (row.event) seenMembers.add(row.event);
      return segmentBranch(row, resolvePlugin, firstOfMember);
    });
  }, [rows, resolvePlugin]);
  return <BranchList branches={branches} cap={cap} openIndex={openIndex} onBranch={onLine} renderDetail={renderDetail} label={label ?? t("Commands")} quiet={quiet} onExpand={onExpand} />;
}
