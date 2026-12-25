import { ExpandableReader } from "../ExpandableReader";
import { attachmentPathName as fileName } from "@codeterm/chat-core";
import { localThumbnailSource, t, tp, type ThumbnailSource, type ToolEvent, type ToolRichResult } from "@codeterm/chat-core";
import { CardChevron } from "../CompactCard";
import { useId, type ReactNode } from "react";
import { useLocalImage } from "../localImage";
import { useMediaSize } from "../media/mediaSizeStore";
import { ToolOutputContent } from "../ToolOutputContent";
import { hasLinkifiableUrl, LinkifiedText } from "../MarkdownLink";
import { ImageResultBody } from "./ImageResultBody";
import { toolEventVisual } from "./toolVisualModel";
import { StatusGlyph } from "./ToolActivityStream";

function thumbnailNote(source: ThumbnailSource): string {
  // A local file is only described once its read has failed.
  if (source.kind === "local") return t("not shown: local file could not be read");
  if (source.reason === "remote") return t("not shown: path is not local, nothing was fetched");
  if (source.reason === "relative") return t("not shown: path is not absolute");
  if (source.reason === "unsupported") return t("not shown: not an image file");
  return t("not shown: no local path reported");
}

function rowSummary(rich: ToolRichResult | undefined, event: ToolEvent): string {
  if (rich?.kind === "web") return rich.query || rich.url || rich.action || event.summary;
  if (rich?.kind === "image") return (rich.path && fileName(rich.path)) || rich.prompt || rich.status || event.summary;
  return event.summary;
}


function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt style={{ color: "var(--ct-muted-fg)" }}>{name}</dt>
      <dd data-field={name} className="m-0 min-w-0 whitespace-pre-wrap break-all" style={{ color: "var(--ct-fg)" }}>{typeof children === "string" ? <LinkifiedText text={children} /> : children}</dd>
    </>
  );
}

export function RichResultCard({ event, expanded, onToggle }: { event: ToolEvent; expanded: boolean; onToggle: () => void }) {
  const regionId = useId();
  const visual = toolEventVisual(event);
  const Glyph = visual.glyph;
  const rich = event.richResult?.kind === event.kind ? event.richResult : undefined;
  const source = localThumbnailSource(rich?.kind === "image" ? rich.path : undefined);
  const thumbnail = useLocalImage(source.kind === "local" ? source.path : undefined);
  const summary = rowSummary(rich, event) || t("Result");
  const linkedSummary = hasLinkifiableUrl(summary);
  const alt = rich?.origin === "viewed"
    ? t("Viewed image: {name}", { name: rich?.path ? fileName(rich.path) : t("local file") })
    : t("Generated image: {name}", { name: rich?.path ? fileName(rich.path) : t("local file") });
  const sized = useMediaSize(source.kind === "local" ? source.path : undefined, "preview");
  // A local picture has its box from the start, so the text fields never come and go around it.
  const pictured = source.kind === "local" && !thumbnail.failed;
  const visualLabel = t(visual.label);
  const statusLabel = event.status === "unresolved" ? t("no result") : t(event.status);

  return (
    <ExpandableReader label={summary} openerPlacement="header">{(fullscreen, opener) => (
    <section
      data-testid="chat-rich-result"
      data-rich-kind={event.kind}
      data-tool-status={event.status}
      aria-label={t("{label} result", { label: visualLabel })}
      className="mx-auto mb-1.5 w-full max-w-4xl min-w-0 overflow-hidden rounded-md"
      style={{
        background: "color-mix(in srgb, var(--ct-surface) 60%, transparent)",
      }}
    >
      <div className="ct-reader-row flex min-w-0 items-center gap-2 pl-3"
        onClick={(e) => { if (e.target instanceof Element && !e.target.closest('button, a, input, select, textarea, [role="button"]')) onToggle(); }}>
        {thumbnail.src ? (
          <img
            data-testid="chat-rich-result-thumbnail"
            src={thumbnail.src}
            alt={alt}
            onError={thumbnail.markFailed}
            className="h-9 w-9 shrink-0 rounded-md border object-cover"
            style={{ borderColor: "var(--ct-border)" }}
            draggable={false}
          />
        ) : source.kind === "local" && (
          // Holds the row's height until the picture arrives, and after a failed read.
          <span aria-hidden className="h-9 w-9 shrink-0 rounded-md border" style={{ borderColor: "var(--ct-border)", background: "color-mix(in srgb, var(--ct-fg) 4%, transparent)" }} />
        )}
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={regionId}
          aria-label={expanded
            ? t("Hide {label} result {summary}", { label: visualLabel, summary })
            : t("Show {label} result {summary}", { label: visualLabel, summary })}
          onClick={onToggle}
          className={`flex min-w-0 ${linkedSummary ? "shrink-0" : "flex-1 pr-3"} items-center gap-2 py-1.5 text-left text-xs hover:bg-[var(--ct-surface)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)] motion-safe:transition-colors motion-reduce:transition-none`}
        >
          <Glyph aria-hidden="true" size={13} className="shrink-0" style={{ color: visual.color }} />
          <span className="shrink-0 font-mono text-[11px] font-semibold" style={{ color: visual.color }}>{visualLabel}</span>
          {!linkedSummary && <span data-testid="chat-rich-result-summary" className="min-w-0 flex-1 truncate font-mono text-[12px]" style={{ color: "var(--ct-fg)" }}>{summary}</span>}
          {!linkedSummary && rich?.resultCount !== undefined && (
            <span data-testid="chat-rich-result-count" className="shrink-0 font-mono text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>
              {tp("{count} result", "{count} results", rich.resultCount)}
            </span>
          )}
          {!linkedSummary && <span data-testid="chat-rich-result-status" role="img" aria-label={statusLabel} className="flex shrink-0"><StatusGlyph status={event.status} /></span>}
        </button>
        {linkedSummary && (
          <>
            <span data-testid="chat-rich-result-summary" className="min-w-0 flex-1 truncate font-mono text-[12px]" style={{ color: "var(--ct-fg)" }}><LinkifiedText text={summary} /></span>
            {rich?.resultCount !== undefined && (
              <span data-testid="chat-rich-result-count" className="shrink-0 font-mono text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>
                {tp("{count} result", "{count} results", rich.resultCount)}
              </span>
            )}
            <span data-testid="chat-rich-result-status" role="img" aria-label={statusLabel} className="flex shrink-0 pr-1"><StatusGlyph status={event.status} /></span>
          </>
        )}
        {opener}
        <CardChevron expanded={expanded} label={expanded ? t("Collapse result") : t("Expand result")} controls={regionId} onToggle={onToggle} className="flex shrink-0 items-center pr-3" />
      </div>
      <div id={regionId} role="region" aria-label={t("{label} result details", { label: visualLabel })} hidden={!expanded && !fullscreen} className="pb-2 pl-8 pr-3">
        {(expanded || fullscreen) && event.result && <ToolOutputContent text={event.result} />}
        {(expanded || fullscreen) && rich?.path && source.kind === "local" && (
          <ImageResultBody src={thumbnail.src} failed={thumbnail.failed} sized={sized} onBroken={thumbnail.markFailed} path={rich.path} localPath={source.path} name={fileName(source.path)} alt={alt} />
        )}
        {(expanded || fullscreen) && (rich ? (
          <dl data-testid="chat-rich-result-detail" className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-[11.5px]">
            {rich.origin && !pictured && <Field name="source">{rich.origin === "viewed" ? t("image view") : t("image generation")}</Field>}
            {rich.query !== undefined && <Field name="query">{rich.query}</Field>}
            {rich.kind === "web" && <Field name="results">{rich.resultCount ?? t("not reported")}</Field>}
            {rich.action && <Field name="action">{rich.action}</Field>}
            {rich.url && <Field name="url">{rich.url}</Field>}
            {rich.pattern && <Field name="pattern">{rich.pattern}</Field>}
            {rich.status && <Field name="status">{rich.status}</Field>}
            {rich.prompt && <Field name="prompt">{rich.prompt}</Field>}
            {rich.kind === "image" && !pictured && <Field name="path">{rich.path ?? t("not reported")}</Field>}
            {rich.kind === "image" && !pictured && <Field name="thumbnail">{thumbnailNote(source)}</Field>}
          </dl>
        ) : (
          <p data-testid="chat-rich-result-unavailable" className="m-0 break-all font-mono text-[11.5px]" style={{ color: "var(--ct-muted-fg)" }}>
            {t("Result details unavailable")}{event.detail ? <>: <LinkifiedText text={event.detail} /></> : ""}
          </p>
        ))}
      </div>
    </section>
    )}</ExpandableReader>
  );
}
