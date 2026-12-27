import { InlineErrorNotice } from "../../shared/ErrorNotice";
import { useRef, useState } from "react";
import { ClipboardCopy, FolderOpen, Link2, Maximize2 } from "lucide-react";
import { LocalArtifactScope, LocalArtifactBlock, localArtifactOpeningAvailable, RichMarkdown, openLocalArtifact, useFullscreenViewer, type LocalPreviewFile } from "@codeterm/chat-ui";
import type { ChatDocument } from "../chatDocuments";
import { insertIntoComposer } from "../composerInsertion";
import { classifyDocumentPath, stripUuidPrefix } from "./documentGroups";
import { BackBar, ChatAction, FileActionsMenu, IconAction, PanelPage, copyText } from "./PanelParts";
import { displayPath } from "./pathTree";
import { lineSuffix, locateSelection, quotedSelection } from "./selectionReference";
import { SelectionBar, useReaderSelection } from "./SelectionBar";
import { t } from "../../../i18n";

const renderMarkdown = (text: string) => <RichMarkdown text={text} />;

function detailDisplayPath(document: ChatDocument, cwd: string | null | undefined, home: string | null): string {
  const classified = classifyDocumentPath(document.path);
  if (classified.group === "attachments") return stripUuidPrefix(document.name);
  if (classified.group === "pad" && classified.relativePath) return classified.relativePath;
  return displayPath(document.path, { cwd, home });
}

export function DocumentDetail({ tabId, document, cwd, home, onBack }: { tabId: string; document: ChatDocument; cwd?: string | null; home: string | null; onBack: () => void }) {
  // A canvas opens straight onto its board; closing it leaves its preview in the panel.
  const [fullscreenRequest, setFullscreenRequest] = useState(document.kind === "canvas" ? 1 : 0);
  const [source, setSource] = useState<LocalPreviewFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFullscreen = Boolean(useFullscreenViewer());
  const readerRef = useRef<HTMLDivElement>(null);
  const selection = useReaderSelection(readerRef);
  const path = detailDisplayPath(document, cwd, home);
  const nonTextMedia = document.kind === "image" || document.kind === "audio" || document.kind === "video" || document.kind === "model3d" || document.kind === "compare";
  const canFullscreen = !inFullscreen && document.kind !== "audio";
  const text = source && !nonTextMedia ? source.data : null;
  const fail = (failure: unknown) => setError(String(failure));
  function addSelection(selected: string) {
    const range = text ? locateSelection(text, selected) : null;
    insertIntoComposer(tabId, { kind: "quote", detail: `${document.name}${lineSuffix(range)}`, content: quotedSelection(document.path, selected, range) });
    window.getSelection()?.removeAllRanges();
  }
  return <PanelPage onBack={onBack} reader bar={<BackBar path={path} onBack={onBack} actions={<>
    {canFullscreen && <IconAction label={t("Fullscreen {name}", { name: document.name })} title={t("Fullscreen")} icon={Maximize2} onClick={() => setFullscreenRequest((value) => value + 1)} />}
    <ChatAction label={t("Ask about {name}", { name: document.name })} text={t("Ask")} onClick={() => insertIntoComposer(tabId, { kind: "document", path: document.path })} />
    <FileActionsMenu items={[
      { label: t("Reveal {name}", { name: document.name }), icon: <FolderOpen size={14} />, title: localArtifactOpeningAvailable(tabId) ? t("Reveal in file manager") : t("Revealing files is available only in the desktop app"), disabled: !localArtifactOpeningAvailable(tabId), onClick: () => void openLocalArtifact(document.path).then(() => setError(null), fail) },
      { label: t("Copy path"), icon: <Link2 size={14} />, onClick: () => void copyText(document.path).catch(() => {}) },
      { label: t("Copy content"), icon: <ClipboardCopy size={14} />, disabled: !text, onClick: () => void copyText(text ?? "").catch(() => {}) },
    ]} />
  </>} />}>
    {error && <InlineErrorNotice error={error} operation={t("opening this document")} blocking />}
    <div ref={readerRef} className="tab-panel__reader">
      <LocalArtifactScope tabId={tabId}><LocalArtifactBlock key={document.path} bare directive={document} fullscreenRequest={fullscreenRequest}
        renderMarkdown={renderMarkdown} onLoaded={setSource} /></LocalArtifactScope>
      <SelectionBar selection={selection} onCopy={(selected) => void copyText(selected).catch(fail)} onAddToChat={addSelection} />
    </div>
  </PanelPage>;
}
