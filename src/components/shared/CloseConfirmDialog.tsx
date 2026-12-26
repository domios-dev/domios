import {
  AlertCircle,
  AlertTriangle,
  Bot,
  ChevronRight,
  Clock,
  Folder,
  GitBranch,
  Network,
  SquareTerminal,
  Users,
  Workflow,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { AgentIcon } from "../AgentIcon";
import { BusyState } from "./BusyState";
import { Button } from "./Button";
import "./closeConfirmDialog.css";
import {
  type CloseConfirmGroup,
  type CloseConfirmRow,
  type CloseConfirmRowIcon,
  type CloseConfirmTargetKind,
  MAX_VISIBLE_CLOSE_ROWS,
} from "./closeConfirmModel";
import { FormDialog } from "./FormDialog";
import { MachineGlyph } from "./MachineGlyph";
import { t } from "../../i18n";

const TARGET_ICONS: Record<CloseConfirmTargetKind, typeof Folder> = {
  Workspace: Folder,
  Team: Users,
  "Orchestration group": Network,
  Tab: SquareTerminal,
};

const DEFAULT_DATA_KIND: Record<CloseConfirmRowIcon, string> = {
  agent: "Agent",
  job: "Job",
  blueprint: "Blueprint",
  lane: "Lane",
};

function RowIcon({ icon, providerId }: { icon: CloseConfirmRowIcon; providerId?: string | null }) {
  if (icon === "agent" && providerId) {
    return (
      <AgentIcon
        providerId={providerId}
        className="shrink-0 text-[14px] text-[var(--ct-muted-fg)]"
        style={{ color: "var(--ct-muted-fg)" }}
      />
    );
  }
  const Icon = icon === "job" ? Clock : icon === "blueprint" ? Workflow : icon === "lane" ? GitBranch : Bot;
  return <Icon size={14} aria-hidden="true" className="shrink-0 text-[var(--ct-muted-fg)]" />;
}

function CloseConfirmRowView({ row }: { row: CloseConfirmRow }) {
  return (
    <div data-kind={row.dataKind ?? row.kind ?? DEFAULT_DATA_KIND[row.icon]} className="flex h-7 min-w-0 items-center gap-2">
      <RowIcon icon={row.icon} providerId={row.providerId} />
      <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--ct-fg)]">{row.name}</span>
      {row.kind !== undefined && <span className="shrink-0 text-[12px] text-[var(--ct-muted-fg)]">{row.kind}</span>}
    </div>
  );
}

function useScrollEdgeHairlines(
  scrollRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  active: boolean,
) {
  const [edges, setEdges] = useState({ top: false, bottom: false });
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!active || !scroller) {
      setEdges({ top: false, bottom: false });
      return;
    }
    const update = () => {
      const top = scroller.scrollTop > 0;
      const bottom = scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1;
      setEdges((previous) => (previous.top === top && previous.bottom === bottom ? previous : { top, bottom }));
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    const Observer = scroller.ownerDocument.defaultView?.ResizeObserver;
    const observer = Observer ? new Observer(update) : null;
    observer?.observe(scroller);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => {
      scroller.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [scrollRef, contentRef, active]);
  return edges;
}

export interface CloseConfirmDialogProps {
  title: string;
  titleIcon?: ReactNode;
  subtitleKind?: CloseConfirmTargetKind;
  machineName?: string;
  machineKind?: string | null;
  consequence: ReactNode;
  consequenceTestId?: string;
  consequencePreWrap?: boolean;
  warnings?: readonly string[];
  warningsAriaLabel?: string;
  groups?: readonly CloseConfirmGroup[];
  loadingLabel?: string;
  error?: string;
  errorSummary?: string;
  onRetry?: () => void;
  cancelLabel?: string;
  confirmLabel: string;
  confirmVariant?: "dangerSolid" | "primary";
  confirmDisabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  cancelTestId?: string;
  confirmTestId?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function CloseConfirmDialog({
  title,
  titleIcon,
  subtitleKind,
  machineName,
  machineKind,
  consequence,
  consequenceTestId,
  consequencePreWrap = false,
  warnings = [],
  warningsAriaLabel = t("Workspace close warnings"),
  groups = [],
  loadingLabel,
  error,
  errorSummary = t("Couldn't check this Team's jobs and lanes."),
  onRetry,
  cancelLabel = t("Cancel"),
  confirmLabel,
  confirmVariant = "dangerSolid",
  confirmDisabled = false,
  ariaLabel,
  testId,
  cancelTestId,
  confirmTestId,
  onCancel,
  onConfirm,
}: CloseConfirmDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const visibleGroups = groups.filter((group) => group.rows.length > 0);
  const hasBody = warnings.length > 0 || visibleGroups.length > 0 || Boolean(loadingLabel) || error !== undefined;
  const edges = useScrollEdgeHairlines(bodyRef, contentRef, hasBody);
  const TargetIcon = subtitleKind ? TARGET_ICONS[subtitleKind] : null;

  const expandGroup = (groupId: string) => {
    bodyRef.current?.focus({ preventScroll: true });
    setExpandedGroups((previous) => {
      const next = new Set(previous);
      next.add(groupId);
      return next;
    });
  };

  return (
    <FormDialog
      titleId={titleId}
      descriptionId={descriptionId}
      ariaLabel={ariaLabel}
      data-testid={testId}
      className="max-w-[440px]"
      flush
      initialFocusRef={cancelRef}
      onCancel={onCancel}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="shrink-0 px-5 pt-5">
        <h2 id={titleId} className="flex items-center gap-2 break-words text-[15px] font-semibold leading-snug text-[var(--ct-fg)]">
          {titleIcon && <span aria-hidden="true" className="inline-flex shrink-0">{titleIcon}</span>}
          <span className="min-w-0">{title}</span>
        </h2>
        {subtitleKind && (
          <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--ct-muted-fg)]">
            {TargetIcon && <TargetIcon size={12} aria-hidden="true" className="shrink-0" />}
            <span className="shrink-0">{t(subtitleKind)}</span>
            {machineName && (
              <>
                <span aria-hidden="true">·</span>
                <MachineGlyph kind={machineKind} size="mark-12" muted />
                <span className="min-w-0 truncate">{machineName}</span>
              </>
            )}
          </div>
        )}
        <p
          id={descriptionId}
          data-testid={consequenceTestId}
          className={`mt-2 text-[13px] leading-[1.5] text-[var(--ct-muted-fg)]${consequencePreWrap ? " whitespace-pre-wrap" : ""}`}
        >
          {consequence}
        </p>
      </div>

      {hasBody && (
        <div
          ref={bodyRef}
          tabIndex={-1}
          data-testid="close-confirm-body"
          data-scrolled-top={edges.top ? "true" : undefined}
          data-scrolled-bottom={edges.bottom ? "true" : undefined}
          className="ct-close-dialog__body mt-4 min-h-0 flex-1 overflow-y-auto px-5"
        >
          <div ref={contentRef} className="flex flex-col gap-3">
            {warnings.length > 0 && (
              <section aria-label={warningsAriaLabel} className="flex flex-col gap-2">
                {warnings.map((warning, index) => (
                  <div key={`${warning}-${index}`} className="flex items-start gap-2 text-[13px] leading-[1.45] text-[var(--ct-fg)]">
                    <AlertTriangle size={14} aria-hidden="true" className="mt-[3px] shrink-0 text-[var(--ct-warn,var(--ct-yellow))]" />
                    <span className="min-w-0 break-words">{warning}</span>
                  </div>
                ))}
              </section>
            )}

            {visibleGroups.map((group) => {
              const expanded = expandedGroups.has(group.id);
              const agentRows = group.rows.filter((row) => row.icon === "agent");
              const nonAgentRows = group.rows.filter((row) => row.icon !== "agent");
              const visibleAgents = expanded ? agentRows : agentRows.slice(0, MAX_VISIBLE_CLOSE_ROWS);
              const remainingAgents = agentRows.length - visibleAgents.length;
              return (
                <section key={group.id} data-testid={group.testId} data-count={group.count ?? group.rows.length}>
                  {group.header && (
                    <div className="flex h-8 min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-[13px] font-semibold text-[var(--ct-fg)]">{group.header}</span>
                      <span className="shrink-0 text-[12px] text-[var(--ct-muted-fg)]">
                        {group.summary ?? String(group.rows.length)}
                      </span>
                    </div>
                  )}
                  <div className={group.header ? "pl-2" : undefined}>
                    {visibleAgents.map((row) => <CloseConfirmRowView key={row.id} row={row} />)}
                    {remainingAgents > 0 && (
                      <button
                        type="button"
                        onClick={() => expandGroup(group.id)}
                        className="flex h-7 w-full items-center rounded px-1 text-left text-[13px] text-[var(--ct-muted-fg)] transition-colors hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
                      >
                        {t("+ {count} more", { count: remainingAgents })}
                      </button>
                    )}
                    {/* Other rows (jobs, lanes…) show the first three; the rest stay one tap away. */}
                    {(expanded ? nonAgentRows : nonAgentRows.slice(0, 3)).map((row) => <CloseConfirmRowView key={row.id} row={row} />)}
                    {!expanded && nonAgentRows.length > 3 && (
                      <button
                        type="button"
                        onClick={() => expandGroup(group.id)}
                        className="flex h-7 w-full items-center rounded px-1 text-left text-[13px] text-[var(--ct-muted-fg)] transition-colors hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
                      >
                        {t("and {count} more", { count: nonAgentRows.length - 3 })}
                      </button>
                    )}
                  </div>
                  {group.caption && (
                    <p className="mt-1 text-[12px] leading-[1.4] text-[var(--ct-muted-fg)]">{group.caption}</p>
                  )}
                </section>
              );
            })}

            {loadingLabel && (
              <div className="ct-close-dialog__loading flex h-7 items-center text-[12px] text-[var(--ct-muted-fg)]">
                <BusyState inline label={loadingLabel} />
              </div>
            )}

            {error !== undefined && (
              <div role="alert" className="flex flex-col gap-1">
                <div className="flex min-h-7 items-center gap-2">
                  <AlertCircle size={14} aria-hidden="true" className="shrink-0 text-[var(--ct-red)]" />
                  <span className="min-w-0 flex-1 text-[13px] text-[var(--ct-fg)]">{errorSummary}</span>
                  {onRetry && (
                    <Button variant="ghost" onClick={onRetry} className="ct-close-dialog__retry shrink-0">
                      Retry
                    </Button>
                  )}
                </div>
                <details className="ct-close-dialog__details pl-[22px] text-[12px] text-[var(--ct-muted-fg)]">
                  <summary className="ct-close-dialog__details-summary flex cursor-pointer items-center gap-1 select-none hover:text-[var(--ct-fg)]">
                    <ChevronRight size={12} aria-hidden="true" className="ct-close-dialog__chevron shrink-0" />
                    <span>Details</span>
                  </summary>
                  <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--ct-muted-fg)]">
                    {error.trim() || t("Close inventory unavailable.")}
                  </pre>
                </details>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="ct-close-dialog__footer shrink-0">
        <Button
          ref={cancelRef}
          variant="outline"
          onClick={onCancel}
          data-testid={cancelTestId}
          className="ct-close-dialog__btn"
        >
          {cancelLabel}
        </Button>
        <Button
          variant={confirmVariant}
          onClick={onConfirm}
          disabled={confirmDisabled}
          data-testid={confirmTestId}
          className="ct-close-dialog__btn"
        >
          {confirmLabel}
        </Button>
      </div>
    </FormDialog>
  );
}
