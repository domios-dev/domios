import { BlueprintPlanLock } from "../Automation/BlueprintPlanLock";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useState, type ReactNode } from "react";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import { AUTOMATION_TONE, stateTone } from "../Automation/styles";
import { jobStateToneCode } from "./jobsModel";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { t } from "../../i18n";

// The stretched ::after makes the whole card open the job while the menu sits above it.
const JOB_OPEN = "flex min-w-0 flex-1 items-center gap-3 text-left outline-none after:absolute after:inset-0 after:rounded-[var(--ct-radius-md)] focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-[var(--ct-accent)]";

export interface JobAction {
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
}

export function JobRow({ jobKey: key, icon, name, meta, idHint, type, state, stateCode, actionItems, onOpen, onTriggerRef, error, heldReason, teamName }: {
  heldReason?: string | null;
  teamName?: string;
  jobKey: string;
  icon: ReactNode;
  name: string;
  meta: string;
  idHint?: string;
  type: string;
  tone: keyof typeof AUTOMATION_TONE;
  state: string;
  /** Raw language-neutral state code used for dot colouring; falls back to `state` when omitted. */
  stateCode?: string;
  actionItems: JobAction[];
  onOpen: () => void;
  onTriggerRef: (element: HTMLButtonElement | null) => void;
  error: string | null;
}) {
  const actionsLabel = t("Actions for {name}", { name });
  const touchMode = useTouchOptimizedUi();
  const [menuOpen, setMenuOpen] = useState(false);
  const reveal = touchMode || menuOpen ? "" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100";
  return <li className="min-w-0">
    <div className="group relative flex min-w-0 items-center gap-2 rounded-[var(--ct-radius-md)] px-3 py-2 text-[var(--ct-fg)] hover:bg-[var(--ct-hover)]">
      <button type="button" data-job-key={key} aria-label={`${name}, ${type}, ${state}`} title={idHint} className={JOB_OPEN} onClick={onOpen}>
        <span className="shrink-0 text-[var(--ct-muted-fg)] max-[479px]:mt-0.5 max-[479px]:self-start" title={type}>{icon}</span>
        <span className="flex min-w-0 flex-1 flex-col gap-1 min-[480px]:flex-row min-[480px]:items-center min-[480px]:gap-3">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[length:var(--ct-font-size-sm)] font-medium">{name}</span>
            <span className="block text-xs text-[var(--ct-muted-fg)] max-[479px]:line-clamp-2 min-[480px]:truncate">{meta}</span>
          </span>
          <span className="flex shrink-0 flex-wrap items-center gap-2 min-[480px]:gap-3">
            {teamName && !name.includes(teamName) && <span className="rounded-full border border-[var(--ct-border)] px-2 py-0.5 text-xs text-[var(--ct-muted-fg)]">{teamName}</span>}
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--ct-muted-fg)]"><BlueprintPlanLock reason={heldReason} /><span className={`h-1.5 w-1.5 rounded-full ${jobStateToneCode(stateCode ?? state) === "scheduled" ? "bg-[var(--ct-green)]" : stateTone(jobStateToneCode(stateCode ?? state))}`} aria-hidden="true" />{state}</span>
          </span>
        </span>
      </button>
      {actionItems.length > 0 ? <DropdownMenu
        menuLabel={actionsLabel}
        items={actionItems}
        onOpenChange={setMenuOpen}
        className={`relative z-[1] flex shrink-0 items-center transition-opacity ${reveal}`}
        trigger={<RowMenuButton ref={onTriggerRef} label={actionsLabel} touchMode={touchMode} />}
      /> : <span aria-hidden="true" className="w-7 shrink-0" />}
    </div>
    {error && <InlineErrorNotice error={error} operation="updating this job" blocking />}
  </li>;
}
