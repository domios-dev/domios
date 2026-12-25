import { useEffect } from "react";
import { DS_CANVAS_FILE_FORMAT, DS_CANVAS_OLD_FORMAT_MESSAGE, isDsCanvasFilePath, msg, t } from "@codeterm/chat-core";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import type { LocalPreviewFile } from "../localArtifactLoader";
import { CanvasPreview } from "./CanvasPreview";
import { CanvasNotice } from "./CanvasNotice";
import { CanvasSourceContext } from "./canvasItems";
import { useCanvasFile } from "./useCanvasFile";

/** A read-only `<ds-canvas src>` preview rendered on the shared `CanvasBoardSurface`. */
export function CanvasFileBlock(props: { src: string; view?: string; fullscreenRequest?: number; onOpen?: () => void; onLoaded?: (file: LocalPreviewFile | null) => void }) {
  if (!isDsCanvasFilePath(props.src)) {
    return (
      <CanvasNotice
        text={t("This canvas file is not available.")}
        reason={t("A canvas file is named NAME.canvas.json, and its first field is \"format\": \"{format}\".", { format: DS_CANVAS_FILE_FORMAT })}
      />
    );
  }
  return <LoadedCanvasFile {...props} />;
}

const LAST_GOOD = msg("This canvas file has an error, so this is its last good version.");

function LoadedCanvasFile({ src, view, fullscreenRequest = 0, onLoaded, onOpen }: { src: string; view?: string; fullscreenRequest?: number; onOpen?: () => void; onLoaded?: (file: LocalPreviewFile | null) => void }) {
  const tabId = useLocalArtifactTabId();
  const file = useCanvasFile(src, tabId);
  const invalid = file.parsed !== null && !file.parsed.ok ? file.parsed : null;
  useEffect(() => {
    onLoaded?.(file.text === null ? null : { data: file.text, media_type: "application/json" });
  }, [onLoaded, file.text]);
  if (file.text === null) {
    if (file.read.status === "error") {
      const machineState = Boolean(file.read.machineState) || file.read.reason.startsWith("The machine that has this file ");
      return <CanvasNotice text={machineState ? file.read.reason : t("This canvas file is not available.")} reason={machineState ? undefined : file.read.reason} />;
    }
    return <div role="status" aria-label="Loading canvas" data-testid="chat-ds-canvas" className="my-2" style={{ height: 320 }} />;
  }
  const stale = invalid !== null && file.canvas ? { text: t(LAST_GOOD), reason: invalid.reason } : undefined;
  const noticeText = file.canvas
    ? t(LAST_GOOD)
    : invalid?.kind === "old_format" || invalid?.kind === "malformed"
      ? t(DS_CANVAS_OLD_FORMAT_MESSAGE)
      : t("This canvas could not be shown because its description is not valid.");
  return (
    <>
      {invalid !== null && <CanvasNotice text={noticeText} reason={invalid.reason} />}
      {file.canvas && (
        <CanvasSourceContext value={src}>
          <CanvasPreview canvas={file.canvas} view={view} fullscreenRequest={fullscreenRequest} onOpen={onOpen} notice={stale} />
        </CanvasSourceContext>
      )}
    </>
  );
}
