import { useId } from "react";
import { ChevronRight } from "lucide-react";
import { templatePurpose, templateTitle, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import { Button } from "../shared/Button";
import { TemplateIcon } from "./TemplateIcon";

/** The Team field: the chosen team, what it is for, and the way to change it. */
export function TemplateHeader({ summary, onChange }: {
  summary: TemplateSummary;
  onChange: () => void;
}) {
  const title = templateTitle(summary);
  const labelId = useId();
  return (
    <div data-testid="template-header" role="group" aria-labelledby={labelId}>
      <div id={labelId} className="mb-1.5 text-[12px] font-medium text-[var(--ct-muted-fg)]">Team</div>
      <div className="ct-card ct-card--static flex items-center gap-3 py-2.5 pl-3 pr-2.5">
        <TemplateIcon icon={summary.icon} size={34} />
        <div className="min-w-0 flex-1">
          <h3 tabIndex={-1} className="truncate text-[13px] font-medium text-[var(--ct-fg)] outline-none">{title}</h3>
          <p className="truncate text-[12px] leading-snug text-[var(--ct-muted-fg)]" title={summary.description}>{templatePurpose(summary.description)}</p>
        </div>
        <Button variant="outline" className="shrink-0 text-xs" onClick={onChange} data-testid="template-change">
          <span>Change team</span><ChevronRight size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
