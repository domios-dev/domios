import { useId, useState } from "react";
import { t } from "../../i18n";
import "./teamTemplates.css";
import type { ProviderDescriptor } from "../../lib/types";
import { BackPill } from "../shared/BackPill";
import { Button } from "../shared/Button";
import {
  consentOrigin, humanizePackageName, managerRoles, templateSource,
  type TemplateSummary,
} from "../../lib/teamTemplates/startModel";
import { useTeamChannelLabel } from "../../lib/teamTemplates/teamChannels";
import { TemplateIdentity } from "./TemplateIdentity";
import { TemplateBrings } from "./TemplateBrings";
import { TemplateAsks } from "./TemplateAsks";
import { TemplateAboutDialog } from "./TemplateAboutDialog";
import { TemplateRoleList } from "./TemplateRoleList";
import { ReadInstructionsButton } from "./ReadInstructionsButton";
import { PinnedFooter } from "./PinnedFooter";
import type { TeamTemplateChoice } from "./useTeamTemplateChoice";
import { harnessRequirements, updateDiffLines } from "../../lib/teamTemplates/exchangeModel";

type TemplatePreview = import("../../lib/transport/teamTemplates").TemplatePreview;
type TemplateUpdateDiff = import("../../../gen/TemplateUpdateDiff").TemplateUpdateDiff;

function UpdateDiff({ diff }: { diff: TemplateUpdateDiff }) {
  const lines = updateDiffLines(diff);
  return (
    <div className="ct-card ct-card--static flex flex-col gap-1 p-3 text-[12px]" role="status" data-testid="template-update-diff">
      <div className="font-medium">
        {t("Updates {name} from {from} to {to}", {
          name: humanizePackageName(diff.name),
          from: diff.from_version,
          to: diff.to_version,
        })}
      </div>
      {lines.length ? <ul className="flex flex-col gap-0.5 text-[var(--ct-muted-fg)]">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
        : <div className="text-[var(--ct-muted-fg)]">Same roles, items and asks.</div>}
      <div className="text-[11px] text-[var(--ct-muted-fg)]">Teams already started keep the version they started with.</div>
    </div>
  );
}

function HarnessNote({ preview, providers, onInstallProvider }: { preview: TemplatePreview; providers: readonly ProviderDescriptor[]; onInstallProvider: (id: string) => void }) {
  const name = (id: string) => providers.find((provider) => provider.id === id)?.display_name ?? id;
  const missing = preview.where_needed?.needs ?? [];
  const missingHarnesses = new Set(missing.flatMap((need) => need.kind === "missing_harness" ? [need.harness] : []));
  const required = harnessRequirements(preview.requires_harnesses ?? [], missingHarnesses);
  const absent = [...new Set([...required.filter((need) => !need.installed).map((need) => need.harness), ...missingHarnesses])];
  const tools = missing.flatMap((need) => need.kind === "missing_tool" ? [need.tool] : []);
  if (required.length === 0 && absent.length === 0 && tools.length === 0) return null;
  const installed = required.filter((need) => need.installed).map((need) => name(need.harness));
  return (
    <span data-testid="template-requires" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {absent.length === 0 && installed.length > 0 && (
        <span>
          {installed.length === 1
            ? t("Needs {harnesses} · installed", { harnesses: installed[0] })
            : installed.length === 2
              ? t("Needs {harnesses} · both installed", { harnesses: t("{first} and {second}", { first: installed[0], second: installed[1] }) })
              : t("Needs {harnesses} · all installed", { harnesses: t("{items}, and {last}", { items: installed.slice(0, -1).join(", "), last: installed[installed.length - 1] }) })}
        </span>
      )}
      {absent.map((harness) => <span key={harness} className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--ct-red)]" />
        <span className="text-[var(--ct-fg)]">{t("Needs {harness} · not installed", { harness: name(harness) })}</span>
        <Button type="button" variant="outline" className="text-xs" onClick={() => onInstallProvider(harness)}>Install</Button>
      </span>)}
      {tools.map((tool) => <span key={tool} className="text-[var(--ct-fg)]">{t("Needs {tool} · not available on this machine", { tool })}</span>)}
    </span>
  );
}

/** A package's identity, roles, payload and asks. Consent mode lets the owner opt out before using it; detail mode is read-only. */
export function TemplateReview({ choice, preview, mode, providers, onExport, onInstallProvider }: {
  choice: TeamTemplateChoice;
  preview: TemplatePreview;
  mode: "consent" | "detail";
  providers: readonly ProviderDescriptor[];
  onExport: () => void;
  onInstallProvider: (providerId: string) => void;
}) {
  const titleId = useId();
  const [reading, setReading] = useState(false);
  const descriptionId = useId();
  const summary: TemplateSummary = preview.form.template;
  const channelLabel = useTeamChannelLabel(summary.provenance === "channel" ? summary.channel : null);
  const source = templateSource(summary, channelLabel);
  const update = choice.update && choice.update.name === summary.name && choice.update.to_version === summary.version ? choice.update : null;
  const consent = mode === "consent";
  const back = choice.view.kind === "review" ? choice.view.back : "gallery";
  const managers = managerRoles(preview.form.roles);
  const workers = preview.form.roles.filter((role) => role.kind === "worker");
  const unverified = consent && preview.consent?.reasons.includes("unverified_package");
  const newGrantsOnly = consent && !unverified && preview.consent?.reasons.includes("new_grants");
  return (
    <section aria-labelledby={titleId} aria-describedby={descriptionId} className="flex flex-col gap-3" data-testid={`template-review-${mode}`}>
      <div><BackPill label={back === "form" ? t("the Team form") : t("templates")} onBack={choice.backFromReview} /></div>
      <TemplateIdentity summary={summary} titleId={titleId} descriptionId={descriptionId} />
      {unverified && <p className="text-[11.5px] text-[var(--ct-muted-fg)]">
        {t("{origin}. Check what it brings and turn off anything you don't want.", { origin: consentOrigin(summary, channelLabel) })}
      </p>}
      {newGrantsOnly && <p className="text-[11.5px] text-[var(--ct-muted-fg)]">
        This team runs local app commands on your machine. Check what it brings and turn off anything you don't want.
      </p>}
      {update && <UpdateDiff diff={update} />}
      <div className="flex flex-col gap-4" data-testid="template-review-body">
        <div className="flex flex-col gap-3">
          <TemplateRoleList title={t("Managers")} roles={managers} preview={preview} providers={providers} />
          <TemplateRoleList title={t("Workers on demand")} roles={workers} preview={preview} providers={providers} />
          <ReadInstructionsButton preview={preview} onClick={() => setReading(true)} />
        </div>
        <div className="flex flex-col gap-3">
          <TemplateBrings payload={preview.payload ?? []} optOut={consent ? choice.optOut : new Set()} onToggle={consent ? choice.setKept : undefined}
            collapsible={false} template={summary} roles={preview.form.roles} />
          <TemplateAsks asks={preview.asks ?? []} />
        </div>
      </div>
      {/* One scroll container: the dialog scrolls and the footer stays pinned at its bottom edge. */}
      {/* The section's gap-3 precedes the sentinel; -13px cancels it and the sentinel's own pixel. */}
      <PinnedFooter sentinelClassName="-mt-[13px]"
        className="flex flex-col gap-2 border-t border-[var(--ct-border)] bg-[var(--ct-surface)] text-[11.5px] text-[var(--ct-muted-fg)]">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <HarnessNote preview={preview} providers={providers} onInstallProvider={onInstallProvider} />
          {/* Use is the consent: Start then runs at once, and the start records it for this exact package. */}
          {consent && <span data-testid="template-consent-note">Using it accepts what's turned on here.</span>}
        </div>
        <div className="flex flex-col-reverse gap-2">
          {consent
            ? <Button type="button" variant="ghost" className="w-full" onClick={choice.openGallery}>Not now</Button>
            : source.exportable && <Button type="button" variant="ghost" className="w-full" onClick={onExport}>Export…</Button>}
          <Button type="button" variant="primary" className="w-full" onClick={choice.acceptReviewed}>Use template</Button>
        </div>
      </PinnedFooter>
      {reading && <TemplateAboutDialog choice={choice} preview={preview} providers={providers} initialSection="roles" onClose={() => setReading(false)} />}
    </section>
  );
}
