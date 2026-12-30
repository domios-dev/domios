import { omittedImageBytes } from "@codeterm/chat-core";
import { OmittedImage } from "../OmittedImage";
import { attachmentPathName, localThumbnailSource, t, tp, toolImageResult, type ThumbnailSource, type ToolEvent } from "@codeterm/chat-core";
import { Eye } from "lucide-react";
import { LocalImageGallery } from "../LocalImageGallery";
import { ToolOutputContent } from "../ToolOutputContent";

function unavailable(source: ThumbnailSource): string | undefined {
  if (source.kind === "local") return undefined;
  if (source.reason === "remote") return t("not shown: path is not local, nothing was fetched");
  if (source.reason === "relative") return t("not shown: path is not absolute");
  if (source.reason === "unsupported") return t("not shown: not an image file");
  return t("not shown: no local path reported");
}

export function ToolImageResult({ events }: { events: readonly ToolEvent[] }) {
  const first = events[0];
  const rich = toolImageResult(first);
  const viewed = rich?.origin === "viewed";
  const series = events.length > 1;
  const sources = events.map(event => {
    const image = toolImageResult(event);
    const source = localThumbnailSource(image?.path);
    return { path: source.kind === "local" ? source.path : image?.path ?? "", id: event.message.id,
      sourceMessageId: event.message.sourceMessageId,
      error: event.status !== "pending" && event.status !== "success" ? event.result?.slice(0, 400).split(/\r?\n/, 1)[0] || t("Image unavailable") : unavailable(source),
      pending: event.status === "pending" };
  });
  const pending = first.status === "pending";
  const omitted = omittedImageBytes(first.message.imageData);
  const hasOmitted = events.some(event => omittedImageBytes(event.message.imageData) != null);
  const data = omitted == null && first.message.imageData && first.message.imageMimeType ? `data:${first.message.imageMimeType};base64,${first.message.imageData}` : undefined;
  const failed = !hasOmitted && !series && Boolean(sources[0].error) && !data;
  const label = failed ? rich?.origin === "generated" ? t("Could not create image") : t("Could not view") : viewed
    ? pending ? t("Viewing image") : series ? tp("Viewed image · {count}", "Viewed images · {count}", events.filter(event => event.status === "success").length) : t("Viewed image")
    : rich?.origin === "generated" ? pending ? t("Creating image") : t("Created image") : t("Image");
  const name = rich?.path ? attachmentPathName(rich.path) : "";
  return <section className="ct-tool-image-result" data-testid="chat-tool-image-result" data-image-origin={rich?.origin} aria-label={name && !series ? `${label} · ${name}` : label}>
    <div className="ct-tool-image-result__line" style={failed ? { color: "var(--ct-red)" } : undefined}>
      <Eye size={14} strokeWidth={1.7} aria-hidden />
      <span className="shrink-0">{label}</span>
      {!series && name && <span className="min-w-0 truncate" title={rich?.path}>· {name}</span>}
    </div>
    <div className="ct-tool-image-result__images">
      {hasOmitted ? events.map((event, index) => {
        const bytes = omittedImageBytes(event.message.imageData);
        if (bytes != null) return <OmittedImage key={event.message.id} bytes={bytes} />;
        const image = toolImageResult(event), source = sources[index];
        const inline = event.message.imageData && event.message.imageMimeType
          ? `data:${event.message.imageMimeType};base64,${event.message.imageData}` : null;
        return inline && !image?.path ? <ToolOutputContent key={event.message.id} text={inline} />
          : <LocalImageGallery key={event.message.id} bare viewed={viewed}
            directive={{ kind: "image", path: source.path, paths: [source.path] }} imageStates={[source]} />;
      }) : data && !rich?.path ? <ToolOutputContent text={data} /> : <LocalImageGallery bare viewed={viewed}
        directive={{ kind: "image", path: sources[0].path, paths: sources.map(source => source.path) }} imageStates={sources} />}
    </div>
  </section>;
}
