import { Fragment, useCallback, useEffect, useId, useMemo, useState } from "react";
import { t } from "../../../i18n";
import { BusyState } from "../../shared/BusyState";
import { BoardPanel, BoardPanelSection } from "./BoardPanel";
import { RefLabel, RefText, type BoardRefs } from "./BoardRefText";
import {
  clipTaskName,
  EVENT_LOG_PAGE,
  EVENT_LINKED_TASKS_PREVIEW,
  EVENT_PART_SEPARATOR,
  EVENT_REVEAL_HIDE_LABEL,
  EVENT_REVEAL_SHOW_LABEL,
  eventLogRows,
  pagerPages,
  planEventPager,
  type EventPager,
  type EventRow,
} from "./missionControlBoardModel";
import type { EventLog } from "./missionControlState";
import type { MilestoneKind } from "../types";

export interface BoardEventLogProps {
  log: EventLog;
  milestoneKinds: readonly MilestoneKind[];
  refs?: BoardRefs;
  /** Page source; defaults to the plan's stored log, newest first. */
  pager?: EventPager;
  /** The moment day labels are read against; defaults to the render time. */
  now?: number;
  planId?: string;
  onOpenTask?: (taskId: string, planId?: string) => void;
}

interface LogRowProps {
  event: EventRow;
  expanded: boolean;
  refs: BoardRefs;
  onToggle: (key: string) => void;
}

const NO_REFS: BoardRefs = new Map();

const clipTaskLabel = (label: string) => clipTaskName(label) ?? label;

function LogRow({ event, expanded, refs, onToggle }: LogRowProps) {
  const bodyId = `mc-board-event-body-${event.key}`;
  const open = expanded && event.expandable;
  return (
    <span data-testid="mc-board-event-row" className="mc-board-log-row">
      <span className="mc-board-log-time">{event.time}</span>
      <span className={`mc-board-log-kind${event.strong ? " mc-board-log-kind-strong" : ""}`}>
        {event.kindLabel}
      </span>
      <span data-testid="mc-board-event-author" className="mc-board-log-author">
        {event.author}
      </span>
      <span
        className={`mc-board-log-message${event.strong ? "" : " mc-board-log-message-quiet"}${
          open ? " mc-board-log-message-open" : ""
        }`}
      >
        {event.linkedTasks.slice(0, open ? undefined : EVENT_LINKED_TASKS_PREVIEW).map((task, index) => (
          <Fragment key={task.id}>
            {index > 0 && EVENT_PART_SEPARATOR}
            <RefLabel id={task.id} refs={refs} fallback={task.name} />
          </Fragment>
        ))}
        {!open && event.linkedTasks.length > EVENT_LINKED_TASKS_PREVIEW && ` +${event.linkedTasks.length - EVENT_LINKED_TASKS_PREVIEW}`}
        {event.linkedTasks.length > 0 && <span className="mc-board-log-sep">{EVENT_PART_SEPARATOR}</span>}
        {event.taskName && (
          <>
            <span data-testid="mc-board-event-task" className="mc-board-log-task">
              {event.taskId ? (
                <RefLabel id={event.taskId} refs={refs} fallback={event.taskName} format={clipTaskLabel} />
              ) : (
                event.taskName
              )}
            </span>
            <span className="mc-board-log-sep">{EVENT_PART_SEPARATOR}</span>
          </>
        )}
        <span
          id={bodyId}
          data-testid="mc-board-event-body"
          data-expanded={open ? "true" : "false"}
          className="mc-board-log-body"
        >
          <span style={open ? { whiteSpace: "pre-wrap" } : undefined}><RefText text={open ? event.body : event.preview} refs={refs} /></span>
        </span>
        {event.runLabel && (
          <span data-testid="mc-board-event-run" className="mc-board-log-run">
            {event.runLabel}
          </span>
        )}
        {event.expandable && (
          <button
            type="button"
            data-testid="mc-board-event-reveal"
            className="mc-board-log-more"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={t(open ? EVENT_REVEAL_HIDE_LABEL : EVENT_REVEAL_SHOW_LABEL)}
            onClick={() => onToggle(event.key)}
          >
            {open ? t("Hide") : t("Show full")}
          </button>
        )}
      </span>
    </span>
  );
}

export function BoardEventLog({ log, milestoneKinds, refs = NO_REFS, pager, now, planId, onOpenTask }: BoardEventLogProps) {
  const source = useMemo(() => pager ?? planEventPager(log), [pager, log]);
  const [pageIndex, setPageIndex] = useState(0);
  const lastIndex = Math.max(0, source.pageCount - 1);
  const index = Math.min(pageIndex, lastIndex);
  const entries = source.page(index);
  const pageRefs = useMemo(() => {
    const next = new Map(refs);
    if (!onOpenTask) return next;
    for (const event of entries ?? []) {
      const sourcePlan = "plan_id" in event && typeof event.plan_id === "string" ? event.plan_id : planId;
      const tasks = [...(event.linked_tasks ?? []), ...(event.task_id ? [{ id: event.task_id, name: event.task_name ?? event.task_id }] : [])];
      for (const task of tasks) {
        next.set(task.id, { label: next.get(task.id)?.label ?? task.name, open: () => onOpenTask(task.id, sourcePlan) });
      }
    }
    return next;
  }, [refs, entries, onOpenTask, planId]);
  useEffect(() => {
    if (entries === null && !source.error) source.load?.(index);
  }, [entries, index, source]);
  const rows = entries ? eventLogRows({ ...log, entries }, milestoneKinds, index * EVENT_LOG_PAGE, now) : [];
  const logId = useId();
  const [openKeys, setOpenKeys] = useState<readonly string[]>([]);
  const toggle = useCallback((key: string) => {
    setOpenKeys((keys) => (keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]));
  }, []);

  return (
    <BoardPanel testId="mc-board-event-log" title={t("What happened")} meta={entries?.length === 0 ? undefined : source.caption}>
      <BoardPanelSection>
        {entries === null && source.error ? <div role="alert">{source.error}<button type="button" onClick={() => source.load?.(index)}>Retry event page</button></div> : entries === null ? (
          <p className="mc-board-note">
            <BusyState inline labelKey="eventLogLoad" data-testid="mc-board-event-log-loading" />
          </p>
        ) : rows.length === 0 ? (
          <p data-testid="mc-board-event-log-empty" className="mc-board-note">
            No events yet.
          </p>
        ) : (
          <div id={logId} className="mc-board-log">
            {rows.map((row) =>
              row.kind === "event" ? (
                <LogRow
                  key={row.key}
                  event={row.event}
                  expanded={openKeys.includes(row.event.key)}
                    refs={pageRefs}
                  onToggle={toggle}
                />
              ) : row.kind === "day" ? (
                <span key={row.key} data-testid="mc-board-event-day" className="mc-board-log-day">
                  {row.label}
                </span>
              ) : (
                <span key={row.key} data-testid="mc-board-event-hour" className="mc-board-log-hour">
                  {row.label}
                </span>
              ),
            )}
          </div>
        )}
        {source.pageCount > 1 && (
          <nav aria-label="Event pages" data-testid="mc-board-event-log-pager" className="mc-board-log-pager">
            <button
              type="button"
              data-testid="mc-board-event-log-newer"
              className="mc-board-chip"
              aria-label="Newer events"
              aria-controls={logId}
              disabled={index === 0}
              onClick={() => setPageIndex(Math.max(0, index - 1))}
            >
              ‹
            </button>
            {pagerPages(index + 1, lastIndex + 1).map((page, position) =>
              page === "gap" ? (
                <span key={`gap-${position}`} aria-hidden="true" className="mc-board-log-pager-gap">
                  …
                </span>
              ) : (
                <button
                  key={page}
                  type="button"
                  data-testid="mc-board-event-log-page"
                  className="mc-board-chip"
                  aria-controls={logId}
                  aria-current={page === index + 1 ? "page" : undefined}
                  onClick={() => setPageIndex(page - 1)}
                >
                  {page}
                </button>
              ),
            )}
            <button
              type="button"
              data-testid="mc-board-event-log-older"
              className="mc-board-chip"
              aria-label="Older events"
              aria-controls={logId}
              disabled={index >= lastIndex}
              onClick={() => setPageIndex(Math.min(lastIndex, index + 1))}
            >
              ›
            </button>
          </nav>
        )}
      </BoardPanelSection>
    </BoardPanel>
  );
}
