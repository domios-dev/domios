import { authorLine } from "../../lib/teamTemplates/exchangeModel";
import { humanizeRoleKey, roleDisplayLabel } from "../../lib/roleKind";
import { templatePurpose, templateTitle, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import type { TemplatePreview } from "../../lib/transport/teamTemplates";
import { TemplateIcon } from "./TemplateIcon";
import { TemplateTrust } from "./TemplateTrust";

type TemplateAsk = import("../../../gen/TemplateAsk").TemplateAsk;
type TemplateRole = TemplatePreview["form"]["roles"][number];

const GOOD_FOR = 4;
const HEADING = "mb-1.5 text-[11px] font-medium text-[var(--ct-muted-fg)]";
const CHIP = "inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px]";

function askLabel(ask: TemplateAsk): string {
  switch (ask.kind) {
    case "network": return "Internet";
    case "repo_write": return "Edits the repo";
    case "shell": return "Runs commands";
    case "browser": return "Uses a browser";
    case "secret": return `Secret ${ask.name}`;
    case "tool": return ask.tool;
    case "script": return "Runs package scripts";
  }
}

const roleName = (role: TemplateRole) => roleDisplayLabel(role.role, role.label);

/**
 * The gallery's right pane: what the selected team is for, the jobs it is good for, who is on it and what it needs.
 * Roles and needs come from the host's preview; until it arrives the summary's worker names stand in.
 */
export function TemplateDetail({ summary, preview, current }: { summary: TemplateSummary; preview: TemplatePreview | undefined; current: boolean }) {
  const title = templateTitle(summary);
  const purpose = templatePurpose(summary.description);
  const when = (summary.when ?? []).slice(0, GOOD_FOR);
  const rest = summary.description.trim().slice(purpose.length).replace(/^[\s:.]+/, "");
  const roles = preview?.form.roles ?? [];
  const starters = roles.filter((role) => role.start === "with_team");
  const later = roles.filter((role) => role.start !== "with_team");
  const asks = preview?.asks ?? [];
  const meta = [summary.version ? `v${summary.version}` : null, authorLine(summary)].filter(Boolean).join(" · ");
  return (
    <section aria-label={`About ${title}`} data-testid="template-detail" className="flex min-w-0 flex-col gap-4">
      <header className="flex items-center gap-3">
        <TemplateIcon icon={summary.icon} size={44} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold text-[var(--ct-fg)]">{title}</h3>
            {current && <span className={`${CHIP} bg-[color-mix(in_srgb,var(--ct-accent)_14%,transparent)] py-0 text-[11px] text-[var(--ct-accent)]`}>Current</span>}
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--ct-muted-fg)]">
            <TemplateTrust summary={summary} />
            {meta && <span>{meta}</span>}
          </div>
        </div>
      </header>

      <div>
        <p className="text-[13px] leading-relaxed text-[var(--ct-fg)]">{purpose}</p>
        {/* Without "good for" lines the rest of the description is the only account of the team. */}
        {when.length === 0 && rest && <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--ct-muted-fg)]">{rest}</p>}
      </div>

      {when.length > 0 && <div>
        <h4 className={HEADING}>Good for</h4>
        <ul className="flex flex-col gap-1">
          {when.map((line) => <li key={line} className="flex gap-2 text-[12.5px] leading-snug text-[var(--ct-fg)]">
            <span aria-hidden="true" className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-[var(--ct-accent)]" />
            <span>{line.charAt(0).toUpperCase()}{line.slice(1)}</span>
          </li>)}
        </ul>
      </div>}

      <div>
        <h4 className={HEADING}>Who's on it</h4>
        {preview ? <>
          {starters.length > 0 && <div className="mb-2 flex flex-wrap items-center gap-1.5" aria-label="Starts with the team">
            <span className="mr-1 text-[12px] text-[var(--ct-muted-fg)]">Starts with the team</span>
            {starters.map((role) => <span key={role.role} className={`${CHIP} bg-[color-mix(in_srgb,var(--ct-accent)_14%,transparent)] text-[var(--ct-fg)]`}>{roleName(role)}</span>)}
          </div>}
          {later.length > 0 && <>
            <div className="mb-1 text-[12px] text-[var(--ct-muted-fg)]">Joins when needed</div>
            <ul aria-label="Joins when needed" className="divide-y divide-[var(--ct-border)] border-t border-[var(--ct-border)]">
              {later.map((role) => <li key={role.role} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3 py-1.5 text-[12px]">
                <span className="truncate font-medium text-[var(--ct-fg)]">{roleName(role)}</span>
                <span className="truncate text-[var(--ct-muted-fg)]" title={role.description ?? undefined}>{role.description ?? (typeof role.start === "object" ? "Runs on a schedule." : "")}</span>
              </li>)}
            </ul>
          </>}
        </> : <p className="text-[12px] text-[var(--ct-muted-fg)]">
          {(summary.worker_names ?? []).length > 0 ? (summary.worker_names ?? []).map(humanizeRoleKey).join(", ") : `${summary.workers} workers`}
        </p>}
      </div>

      {asks.length > 0 && <div>
        <h4 className={HEADING}>Needs</h4>
        <div className="flex flex-wrap gap-1.5">
          {asks.map((ask, index) => <span key={`${ask.kind}-${index}`} className="rounded-md border border-[var(--ct-border)] px-2 py-0.5 text-[11.5px] text-[var(--ct-muted-fg)]">{askLabel(ask)}</span>)}
        </div>
      </div>}
    </section>
  );
}
