import { X } from "lucide-react";
import { msg, t } from "../../i18n";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import { planViewModeLabel, type ActivePlanViewMode, type PlanViewMode } from "./planViewMode";
import { usePresence, type PresenceMotion } from "./usePresence";

const BOARD_OPTIONS: readonly SegmentedOption<ActivePlanViewMode>[] = [
  { value: "board", label: planViewModeLabel("board") },
];

const RESOURCE_OPTIONS: readonly SegmentedOption<ActivePlanViewMode>[] = [
  { value: "apps", label: planViewModeLabel("apps") },
  { value: "jobs", label: planViewModeLabel("jobs") },
];

const PLAN_OPTIONS: readonly SegmentedOption<ActivePlanViewMode>[] = [
  { value: "spec", label: planViewModeLabel("spec") },
  { value: "plan", label: planViewModeLabel("plan") },
  { value: "tasks", label: planViewModeLabel("tasks") },
];

const MODE_GROUPS: ReadonlyArray<{
  key: "board" | "resources" | "plan";
  label: string;
  options: readonly SegmentedOption<ActivePlanViewMode>[];
}> = [
  { key: "board", label: msg("Board view"), options: BOARD_OPTIONS },
  { key: "resources", label: msg("Team apps and jobs"), options: RESOURCE_OPTIONS },
  { key: "plan", label: msg("Plan views"), options: PLAN_OPTIONS },
];

const TEMPORARY_TAB_MOTION: PresenceMotion = {
  enter: "ct-segmented-donut-grow",
  exit: "ct-plan-view-segment-shrink",
};

export interface TemporaryModeTab {
  value: string;
  label: string;
  closeLabel: string;
  tabId: string;
  panelId: string;
  onClose: () => void;
}

export function PlanViewModeSwitch({
  value,
  onChange,
  temporaryTab,
}: {
  value: PlanViewMode | string;
  onChange: (mode: PlanViewMode) => void;
  temporaryTab?: TemporaryModeTab | null;
}) {
  const temporary = usePresence<TemporaryModeTab, HTMLDivElement>(temporaryTab ?? null, TEMPORARY_TAB_MOTION);
  const temporaryItem = temporary.item;
  const temporaryClosing = temporary.state === "closing";

  return (
    <div
      data-testid="plan-view-mode-switch"
      className="plan-view-modes"
      role="navigation"
      aria-label="Team views"
    >
      {MODE_GROUPS.map((group) => {
        const activeInGroup = group.options.some((option) => option.value === value)
          ? (value as ActivePlanViewMode)
          : null;
        return (
          <div key={group.key} data-group={group.key} className="plan-view-modes__group-slot">
            <Segmented<ActivePlanViewMode>
              height={28}
              aria-label={t(group.label)}
              data-testid={`plan-view-segmented-${group.key}`}
              className="plan-view-modes__segmented"
              value={activeInGroup}
              options={group.options.map((option) => ({ ...option, label: t(option.label) }))}
              onChange={onChange}
            />
          </div>
        );
      })}
      {temporaryItem && (
        <div
          ref={temporary.ref}
          data-group="temporary"
          data-state={temporary.state ?? undefined}
          data-testid="plan-view-temporary-group"
          inert={temporaryClosing || undefined}
          className="plan-view-modes__group plan-view-modes__group--temporary"
        >
          <button
            type="button"
            role="tab"
            id={temporaryClosing ? undefined : temporaryItem.tabId}
            aria-controls={temporaryClosing ? undefined : temporaryItem.panelId}
            data-value={temporaryItem.value}
            data-testid="plan-view-temporary-tab"
            aria-selected={!temporaryClosing && temporaryItem.value === value}
            className="plan-view-modes__option plan-view-modes__option--temporary"
            title={temporaryItem.label}
          >
            {temporaryItem.label}
          </button>
          <button
            type="button"
            data-testid="plan-view-temporary-tab-close"
            aria-label={temporaryItem.closeLabel}
            title={t("{label} (Esc)", { label: temporaryItem.closeLabel })}
            className="plan-view-modes__close"
            onClick={temporaryItem.onClose}
          >
            <X size={11} aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}
