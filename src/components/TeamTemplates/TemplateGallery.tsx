import { useId, useRef, useState, type RefObject } from "react";
import { t, msg } from "../../i18n";
import { Loader2 } from "lucide-react";
import { BackPill } from "../shared/BackPill";
import { BusySpinner } from "../shared/BusyState";
import { Segmented } from "../shared/Segmented";
import { Button } from "../shared/Button";
import { DropdownMenu } from "../shared/DropdownMenu";
import { KebabGlyph } from "../shared/RowMenuButton";
import { nativeBridge } from "../../lib/nativeBridge";
import { useTauriFileDrop } from "../../hooks/terminal/useTauriFileDrop";
import { galleryEntries, templatePurpose, templateSource, templateTitle, type GalleryFilter, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import { folderEntryPath, storedZip } from "../../lib/teamTemplates/storedZip";
import { CurrentChip, TemplateDetail } from "./TemplateDetail";
import { TemplateIcon } from "./TemplateIcon";
import { TemplateTrust } from "./TemplateTrust";
import { PinnedFooter } from "./PinnedFooter";
import { useSelectedTemplateCard } from "./useSelectedTemplateCard";
import { templateCatalogKey, type TemplateCatalogStatus } from "./useTemplateCatalogRefusals";
import type { BlockedTemplate, TeamTemplateChoice } from "./useTeamTemplateChoice";

const FILTERS: { value: GalleryFilter; label: string }[] = [
  { value: "all", label: msg("All") }, { value: "builtin", label: msg("Built-in") }, { value: "mine", label: msg("Mine") }, { value: "friends", label: msg("From friends") },
];
/** Shown only once a community channel brings a team, so the usual gallery keeps its four sources. */
const CHANNELS_FILTER = { value: "channels" as const, label: msg("Channels") };

const EMPTY: Record<GalleryFilter, string> = {
  all: "No templates match.",
  builtin: "No built-in template matches.",
  mine: "Templates you save or import appear here.",
  friends: "Teams shared with you in Neighborhood appear here.",
  channels: "Teams from channels you add appear here.",
};

/** A row menu item is about 30 px tall; the menu flips above its kebab when the footer would sit under it. */
const MENU_ROW = 30;
const MENU_CHROME = 12;

const same = (a: TemplateSummary, b: TemplateSummary) => a.name === b.name && a.version === b.version;
const isBlocked = (summary: TemplateSummary, blocked: BlockedTemplate | null) =>
  blocked !== null && blocked.name === summary.name && (blocked.version === null || blocked.version === summary.version);

function TemplateCard({ summary, selected, current, status, confirming, choice, footerRef, onSelect, onUse, onExport, onDelete, onCancelDelete, onConfirmDelete }: {
  summary: TemplateSummary;
  selected: boolean;
  /** The team the form has now. */
  current: boolean;
  status: TemplateCatalogStatus | undefined;
  confirming: boolean;
  choice: TeamTemplateChoice;
  footerRef: RefObject<HTMLElement | null>;
  onSelect: () => void;
  /** Takes the team into the form: a double click, or Enter on the row already shown. */
  onUse: () => void;
  onExport: (summary: TemplateSummary, share?: boolean) => void;
  onDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const title = templateTitle(summary);
  const reasonId = useId();
  const ready = status?.kind === "ready";
  const blocked = status?.kind === "refused";
  const failure = status && status.kind !== "ready" ? status.reason : null;
  const reason = failure ? [failure.message, ...failure.reasons].join(" ") : !ready ? t("Checking…") : undefined;
  const cardRef = useSelectedTemplateCard(selected && !confirming, reason);
  const source = templateSource(summary);
  // Built-in and Mine read plainly; a team from someone else or a channel says where it came from on its card.
  const showSource = source.unverified || source.filter === "friends" || source.filter === "channels";
  const [placement, setPlacement] = useState<"bottom-end" | "top-end">("bottom-end");
  const menuItems = [
    ...(source.exportable ? [{ label: t("Export…"), onClick: () => onExport(summary) }] : []),
    ...(source.owned ? [{ label: t("Share to Neighborhood…"), onClick: () => onExport(summary, true) }] : []),
    ...(source.deletable ? [{ label: t("Delete"), onClick: onDelete }] : []),
  ];
  const placeMenu = (trigger: HTMLElement) => {
    const below = (footerRef.current?.getBoundingClientRect().top ?? window.innerHeight) - trigger.getBoundingClientRect().bottom;
    setPlacement(below < menuItems.length * MENU_ROW + MENU_CHROME ? "top-end" : "bottom-end");
  };
  if (confirming) {
    return (
      <li role="group" aria-label={t("Delete {title}", { title })} className="template-gallery-card flex flex-wrap items-center gap-2 px-3 py-2.5 text-[12px]" data-testid="template-delete-confirm">
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{t("Delete {title}?", { title })}</span>
          <span className="block text-[11px] text-[var(--ct-muted-fg)]">Teams already started keep running.</span>
        </span>
        <Button variant="ghost" className="text-xs" autoFocus onClick={onCancelDelete}>Cancel</Button>
        <Button variant="danger" className="text-xs" onClick={onConfirmDelete}>Delete</Button>
      </li>
    );
  }
  return (
    <li ref={cardRef} data-blocked={blocked || undefined} data-selected={selected} className="template-gallery-card group flex min-w-0 flex-col">
      <div className="flex min-w-0 items-start gap-1">
        {/* A click shows the team in the detail pane; Use, a double click or Enter on the shown row takes it. */}
        <button type="button" aria-pressed={selected} aria-label={reason ? `${title}: ${reason}` : undefined} aria-describedby={reason ? reasonId : undefined} title={reason ?? summary.description} aria-disabled={!ready || choice.pending}
          onClick={onSelect}
          onDoubleClick={() => { if (ready && !choice.pending) onUse(); }}
          onKeyDown={(event) => {
            if (event.code === "Enter" || event.code === "Space") {
              event.preventDefault();
              if (event.repeat) return;
              if (event.code === "Enter" && selected && ready && !choice.pending) onUse();
              else event.currentTarget.click();
            }
          }}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[inherit] py-2 pl-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--ct-accent)]">
          <TemplateIcon icon={summary.icon} size={30} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              {/* Narrow rows give the title two lines rather than cutting it after a word or two. */}
              <span className="truncate text-[13px] font-medium max-sm:line-clamp-2 max-sm:whitespace-normal max-sm:break-words">{title}</span>
              {current && <CurrentChip />}
              {showSource && <span className="flex min-w-0 max-w-[55%] shrink-0 text-[11px] text-[var(--ct-muted-fg)]" data-testid="template-card-source">
                <TemplateTrust summary={summary} inline />
              </span>}
            </span>
            <span className="line-clamp-2 text-[12px] leading-snug text-[var(--ct-muted-fg)]" title={summary.description}>{templatePurpose(summary.description)}</span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1 self-start py-2 pr-1.5">
          {/* The transient check is a fixed-size spinner, so row text keeps its width; the sr-only reason names it. */}
          {!ready && !status && <span aria-hidden="true" title={reason} className="inline-flex h-[18px] items-center text-[var(--ct-muted-fg)]">
            <BusySpinner icon={Loader2} size={12} />
          </span>}
          {status && !ready && <span className={`text-[11px] ${blocked ? "text-[var(--ct-red)]" : "text-[var(--ct-muted-fg)]"}`}
            title={reason} data-testid={blocked ? "template-card-blocked" : undefined}>
            {blocked ? t("Can't start") : t("Unavailable")}
          </span>}
          {reason && <span id={reasonId} className="sr-only">{reason}</span>}
          {summary.provenance !== "builtin" && menuItems.length > 0 && (
            <span className="inline-flex" onPointerDownCapture={(event) => placeMenu(event.currentTarget)}
              onKeyDownCapture={(event) => placeMenu(event.currentTarget)}>
              <DropdownMenu menuLabel={t("{title} actions", { title })} placement={placement} items={menuItems}
                trigger={<Button variant="icon" aria-label={t("More actions for {title}", { title })} aria-haspopup="menu"><KebabGlyph /></Button>} />
            </span>
          )}
        </div>
      </div>
      {selected && failure && <div role="alert" data-testid="template-blocked-start" aria-label={`${title}: ${reason}`}
        className="border-t border-[var(--ct-border)] px-3 py-2 text-[12px]">
        <div className="font-medium">{title}</div>
        <div>{failure.message}</div>
        {failure.reasons.map((detail) => <div key={detail}>{detail}</div>)}
      </div>}
    </li>
  );
}

/** "or open one": the native dialog on desktop; on the web a file input and a folder input feeding the same import. */
function OpenPackage({ choice }: { choice: TeamTemplateChoice }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const link = "text-[var(--ct-accent)] hover:underline";
  if (nativeBridge.dialogs) {
    const openFile = async () => {
      const picked = await nativeBridge.dialogs?.open({ multiple: false, directory: false, filters: [{ name: t("Team package"), extensions: ["team", "yaml", "yml"] }] });
      if (typeof picked === "string") choice.importPath(picked);
    };
    return <>{t(", or")} <button type="button" className={link} onClick={() => { void openFile(); }}>{t("open one")}</button></>;
  }
  const pickFolder = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const folder = files[0].webkitRelativePath.split("/")[0] || "package";
    const entries = await Promise.all(files.map(async (file) => ({
      path: folderEntryPath(file.webkitRelativePath || file.name),
      data: new Uint8Array(await file.arrayBuffer()),
    })));
    const zip = storedZip(entries);
    choice.importUpload(new Blob([zip.buffer as ArrayBuffer], { type: "application/zip" }), `${folder}.team`);
  };
  return <>
    {t(", or")} <button type="button" className={link} onClick={() => fileRef.current?.click()}>{t("open one")}</button>
    {" "}{t("or a")} <button type="button" className={link} onClick={() => folderRef.current?.click()}>{t("folder")}</button>
    <input ref={fileRef} type="file" accept=".team,.yaml,.yml" hidden aria-label="Open a team package" data-testid="template-open-file"
      onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) choice.importUpload(file, file.name);
      }} />
    <input ref={folderRef} type="file" hidden aria-label="Open a team package folder" data-testid="template-open-folder"
      {...{ webkitdirectory: "", directory: "" }}
      onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        void pickFolder(files);
      }} />
  </>;
}

export function TemplateGallery({ choice, onExport }: { choice: TeamTemplateChoice; onExport: (summary: TemplateSummary, share?: boolean) => void }) {
  const [chosenFilter, setFilter] = useState<GalleryFilter>("all");
  const [query, setQuery] = useState("");
  const current = choice.chosen?.form.template ?? choice.defaultSummary;
  const [selected, setSelected] = useState<TemplateSummary>(current);
  const [confirming, setConfirming] = useState<TemplateSummary | null>(null);
  const zoneRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const { isDragOver } = useTauriFileDrop({ containerRef: zoneRef, onPaths: (paths) => paths[0] && choice.importPath(paths[0]), onError: choice.setNotice });
  const catalog = choice.catalog;
  const filters = (catalog?.templates.some((summary) => summary.provenance === "channel") ? [...FILTERS, CHANNELS_FILTER] : FILTERS)
    .map((option) => ({ ...option, label: t(option.label) }));
  // Removing the last community channel takes its filter away; the gallery falls back to All.
  const filter = filters.some((option) => option.value === chosenFilter) ? chosenFilter : "all";
  const entries = galleryEntries(catalog?.templates ?? [], catalog?.recall ?? null, choice.defaultSummary, filter, query);
  const status = (summary: TemplateSummary): TemplateCatalogStatus | undefined => isBlocked(summary, choice.blocked)
    ? { kind: "refused", reason: choice.blocked!.refusal }
    : choice.catalogStatuses[templateCatalogKey(summary)];
  const isCurrent = (summary: TemplateSummary) => summary.name === current.name && (!choice.chosen || summary.version === current.version);
  // The catalog's entry carries the "good for" lines and authors the built-in fallback summary lacks. A filter or search
  // that hides the selected team shows the first visible one instead, so Use never acts on a team the list hides.
  const matches = (summary: TemplateSummary) => summary.name === selected.name && (!selected.version || summary.version === selected.version);
  const shown: TemplateSummary | null = entries.find(matches) ?? entries[0] ?? (catalog ? null : selected);
  const shownStatus = shown ? status(shown) : undefined;
  const use = (summary: TemplateSummary) => {
    if (isCurrent(summary)) choice.backToForm();
    else choice.choose(summary);
  };
  const usable = shownStatus?.kind === "ready" && !choice.pending;
  return (
    <div className="flex flex-col gap-3" data-testid="template-gallery">
      <div className="flex items-center gap-2.5">
        <BackPill label={t("the Team form")} onBack={choice.backToForm} />
        <h3 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-[var(--ct-fg)] outline-none">Choose a team</h3>
        <button type="button" onClick={() => choice.openSettings("team-channels")} data-testid="template-more-teams"
          className="shrink-0 rounded px-1 text-[12px] text-[var(--ct-accent)] outline-none hover:underline focus-visible:ring-1 focus-visible:ring-[var(--ct-accent)]">
          More teams…
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" aria-label="Search templates" placeholder="Search teams" value={query} onChange={(event) => setQuery(event.target.value)}
          className="min-w-[12rem] flex-1 rounded-full border border-[var(--ct-border)] bg-[var(--ct-bg)] px-3 py-1.5 text-[12px] outline-none focus-visible:border-[var(--ct-accent)]" />
        <Segmented aria-label={t("Template source")} value={filter} options={filters} onChange={setFilter} className="w-full sm:w-[23rem] sm:shrink-0" />
      </div>
      <div ref={zoneRef} className={`template-gallery-split ${isDragOver ? "is-drag-over" : ""}`} data-testid="template-drop-zone" data-drag-over={isDragOver || undefined}>
        {/* A fixed height, so the dialog keeps its size while the filter or the shown team changes. */}
        <ul className={`template-gallery-list flex flex-col gap-0.5 overflow-y-auto p-1.5 ${isDragOver ? "opacity-40" : ""}`} aria-label="Templates" aria-busy={!catalog}>
          {entries.map((summary) => (
            <TemplateCard key={`${summary.name}@${summary.version}`} summary={summary} selected={shown !== null && same(summary, shown)} current={isCurrent(summary)} status={status(summary)} choice={choice} footerRef={footerRef}
              confirming={confirming !== null && same(summary, confirming)}
              onSelect={() => setSelected(summary)} onUse={() => use(summary)} onExport={onExport} onDelete={() => setConfirming(summary)} onCancelDelete={() => setConfirming(null)}
              onConfirmDelete={() => { choice.remove(summary); setConfirming(null); }} />
          ))}
          {catalog && entries.length === 0 && <li className="grid flex-1 place-items-center px-6 text-center text-[12px] text-[var(--ct-muted-fg)]" data-testid="template-gallery-empty">
            {query.trim() ? t("No templates match.") : t(EMPTY[filter])}
          </li>}
          {catalog?.error && <li className="text-[12px] text-[var(--ct-muted-fg)]">{catalog.error}</li>}
        </ul>
        <div className="template-gallery-detail overflow-y-auto">
          {isDragOver
            ? <div className="grid h-full place-items-center text-[12px] text-[var(--ct-muted-fg)]">Release to preview</div>
            : shown && <TemplateDetail summary={shown} preview={shownStatus?.kind === "ready" ? shownStatus.preview : undefined} current={isCurrent(shown)} />}
        </div>
      </div>
      {/* Pinned like the form's footer, so a refusal above never pushes Use out of the dialog. */}
      <PinnedFooter sentinelClassName="-mt-[13px]" className="flex flex-col gap-2 border-t border-[var(--ct-border)] bg-[var(--ct-surface)] sm:flex-row sm:items-center sm:gap-3">
        <div ref={footerRef} data-invalid={choice.notice ? true : undefined} className={`min-w-0 flex-1 text-[12px] ${choice.notice ? "text-[var(--ct-red)]" : "text-[var(--ct-muted-fg)]"}`}>
          {choice.notice
            ? <span role="alert">{choice.notice}</span>
            : <><span>{t("Drop a .team, .team.yaml or folder on the list")}</span><OpenPackage choice={choice} /></>}
        </div>
        {shown && <Button variant="primary" className="w-full text-xs sm:w-auto" data-testid="template-use" disabled={!usable} onClick={() => use(shown)}>
          {isCurrent(shown) ? t("Keep {title}", { title: templateTitle(shown) }) : t("Use {title}", { title: templateTitle(shown) })}
        </Button>}
      </PinnedFooter>
    </div>
  );
}
