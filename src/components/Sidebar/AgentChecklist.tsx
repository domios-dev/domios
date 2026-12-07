import type { PlanView as Plan } from "../Canvas/planProjection";
import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Circle, CircleAlert, CircleCheck, CircleDot, CircleMinus } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { BusyState } from "../shared/BusyState";
import { ChecklistItemDetail } from "./ChecklistItemDetail";
import { ChecklistReadFailure } from "./ChecklistReadFailure";
import { useAgentChecklist } from "./useAgentChecklists";
import {
  checklistStateLabel,
  type AgentChecklistItem,
  type AgentChecklistState,
} from "./agentChecklistModel";

export interface ChecklistToggle {
  expanded: boolean;
  controlsId: string;
  onToggle: () => void;
}

function StateGlyph({ state }: { state: AgentChecklistState }) {
  const Icon = state === "done" ? CircleCheck
    : state === "in_progress" ? CircleDot
    : state === "blocked" ? CircleAlert
    : state === "skipped" ? CircleMinus
    : Circle;
  return <Icon size={10} strokeWidth={1.75} aria-hidden="true" className="sidebar-agent-checklist__glyph" />;
}

function SidebarAgentChecklist({ item, plans, tabId }: { item: AgentChecklistItem; plans: readonly Plan[]; tabId: string }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLLIElement>(null);
  const detailId = useId();
  return <li ref={anchor} data-state={item.state} className="sidebar-agent-checklist__item cursor-pointer"
    role="button" tabIndex={0} aria-expanded={open} aria-controls={open ? detailId : undefined}
    onClick={(event) => { event.stopPropagation(); setOpen((value) => !value); }}
    onKeyDown={(event) => {
      if (event.target !== event.currentTarget) return;
      if (event.code === "Enter" || event.code === "Space") {
        event.preventDefault(); event.stopPropagation(); setOpen(true);
      }
    }}>
    <StateGlyph state={item.state} />
    <span className="sidebar-agent-checklist__title" title={item.reason ? `${item.title} — ${item.reason}` : item.title}>{item.title}</span>
    <span className="sidebar-agent-checklist__state">{checklistStateLabel(item.state)}</span>
    <AnchoredPopover open={open} anchor={anchor} placement="bottom-start" width={300} onClose={() => setOpen(false)}>
      <ChecklistItemDetail id={detailId} item={item} plans={plans} tabId={tabId} onClose={() => setOpen(false)} />
    </AnchoredPopover>
  </li>;
}

function AgentChecklistRegion({ id, tabId, title, plans }: { id: string; tabId: string; title: string; plans: readonly Plan[] }) {
  const view = useAgentChecklist(tabId);
  const items = view.status === "ready" ? view.checklist?.items ?? [] : [];
  return (
    <section id={id} role="region" aria-label={`Checklist of ${title}`} className="sidebar-agent-checklist">
      {view.status === "ready" && view.checklist?.proposal?.state === "proposed" && <p role="status" className="sidebar-agent-checklist__note">Not reviewed yet</p>}
      {view.status === "loading" ? (
        <BusyState inline label="Loading checklist" phase="work" className="sidebar-agent-checklist__note" />
      ) : view.status === "error" ? (
        <ChecklistReadFailure error={view.error} onRetry={view.retry} />
      ) : items.length === 0 ? (
        <p className="sidebar-agent-checklist__note">No checklist</p>
      ) : (
        <ol className="sidebar-agent-checklist__items">
          {items.map((item) => (
            <SidebarAgentChecklist key={item.id} item={item} plans={plans} tabId={tabId} />
          ))}
        </ol>
      )}
    </section>
  );
}

export function AgentChecklistDisclosure({ tabId, title, children, plans = [] }: {
  tabId: string;
  title: string;
  plans?: readonly Plan[];
  children: (toggle: ChecklistToggle, detail: ReactNode) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const controlsId = useId();
  const onToggle = useCallback(() => setExpanded((open) => !open), []);
  const toggle = useMemo(() => ({ expanded, controlsId, onToggle }), [expanded, controlsId, onToggle]);
  const detail = expanded ? <AgentChecklistRegion key={tabId} id={controlsId} tabId={tabId} title={title} plans={plans} /> : null;
  return <>{children(toggle, detail)}</>;
}

/** The checklist's own mark: three list rows, each a bullet and a line. While the agent works it stands in for
 *  the activity dots, and its rows light one after another, top to bottom, in the dots' rhythm: the same three
 *  dots, now visibly walking a list. At rest it is still. */
export function ChecklistGlyph({ rhythm }: { rhythm?: "work" | "thinking" | "streaming" | "compacting" }) {
  return <span aria-hidden="true" className="ct-checklist-glyph" data-rhythm={rhythm}><i /><i /><i /></span>;
}

export function ChecklistToggleButton({ toggle, title, working }: { toggle: ChecklistToggle; title: string; working?: { label: string; rhythm: "work" | "thinking" | "streaming" | "compacting" } }) {
  const label = working ? `Checklist for ${title}, ${working.label}` : `Checklist for ${title}`;
  return (
    <button
      type="button"
      aria-expanded={toggle.expanded}
      aria-controls={toggle.controlsId}
      aria-label={label}
      title={label}
      data-expanded={toggle.expanded ? "true" : "false"}
      data-working={working ? "true" : undefined}
      data-testid={working ? "tab-working-activity" : undefined}
      className="sidebar-checklist-toggle"
      onClick={(event) => {
        event.stopPropagation();
        toggle.onToggle();
      }}
    >
      <ChecklistGlyph rhythm={working?.rhythm} />
    </button>
  );
}
