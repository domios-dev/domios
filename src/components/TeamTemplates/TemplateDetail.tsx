import { authorLine } from "../../lib/teamTemplates/exchangeModel";
import { humanizeRoleKey, roleDisplayLabel } from "../../lib/roleKind";
import { roleTiming, templatePurpose, templateTitle, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import type { TemplatePreview } from "../../lib/transport/teamTemplates";
import { Chip } from "../shared/Chip";
import { TemplateAsks } from "./TemplateAsks";
import { TemplateIcon } from "./TemplateIcon";
import { TemplateTrust } from "./TemplateTrust";
import { WorkerChips } from "./WorkerChips";
import { t } from "../../i18n";

/** The marker the gallery row and the detail both give the team the form has now. */
export const CurrentChip = () => <Chip variant="accent" data-testid="template-current">Current</Chip>;

/**
 * The gallery's right pane: what the selected team is for, when to use it, who is on it and what it asks for. It is
 * built from the same parts as the start form and the About dialog; until the host's preview arrives, the summary's
 * worker names stand in for the roles.
 */
export function TemplateDetail({ summary, preview, current }: { summary: TemplateSummary; preview: TemplatePreview | undefined; current: boolean }) {
  const title = templateTitle(summary);
  const purpose = templatePurpose(summary.description);
  const when = summary.when ?? [];
  const managers = preview?.form.roles.filter((role) => role.kind === "manager") ?? [];
  const meta = [summary.version ? `v${summary.version}` : null, authorLine(summary)].filter(Boolean).join(" · ");
  return (
    <section aria-label={t("About {title}", { title })} data-testid="template-detail" className="flex min-w-0 flex-col gap-4 text-[12px]">
      <header className="flex items-center gap-3">
        <TemplateIcon icon={summary.icon} size={44} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold text-[var(--ct-fg)]">{title}</h3>
            {current && <CurrentChip />}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[var(--ct-muted-fg)]">
            <TemplateTrust summary={summary} />
            {meta && <span>{meta}</span>}
          </div>
        </div>
      </header>

      {/* Without "when to use" lines the whole description is the only account of the team. */}
      <p className="text-[13px] leading-relaxed text-[var(--ct-fg)]">{when.length > 0 ? purpose : summary.description}</p>

      {when.length > 0 && <section aria-label="When to use" className="flex flex-col gap-1">
        <div className="text-[11px] text-[var(--ct-muted-fg)]">When to use</div>
        <ul className="list-disc pl-5 leading-snug">{when.map((line) => <li key={line}>{line}</li>)}</ul>
      </section>}

      {preview ? <>
        {managers.length > 0 && <div className="flex flex-col gap-1" role="group" aria-label="Managers">
          <span className="text-[11px] text-[var(--ct-muted-fg)]">Managers</span>
          <div className="flex flex-wrap gap-1.5">
            {managers.map((role) => <Chip key={role.role} variant={role.start === "with_team" ? "accent" : "muted"} title={roleTiming(role.start) ?? t("Starts with the team")}>
              {roleDisplayLabel(role.role, role.label)}
            </Chip>)}
          </div>
        </div>}
        <WorkerChips preview={preview} />
        <TemplateAsks asks={preview.asks ?? []} />
      </> : !!summary.worker_names?.length && <p className="text-[var(--ct-muted-fg)]">{summary.worker_names.map(humanizeRoleKey).join(", ")}</p>}
    </section>
  );
}
