import { useState } from "react";
import { FolderOpen, Link2 } from "lucide-react";
import { attachmentPathName } from "@codeterm/chat-core";
import { LocalArtifactScope, localArtifactOpeningAvailable, openLocalArtifact } from "@codeterm/chat-ui";
import type { MediaInspectorTarget } from "../../../../packages/chat-ui/src/blocks/mediaInspector";
import { VideoBlock } from "../../../../packages/chat-ui/src/blocks/VideoBlock";
import { Model3dBlock } from "../../../../packages/chat-ui/src/blocks/Model3dBlock";
import { CompareBlock } from "../../../../packages/chat-ui/src/blocks/CompareBlock";
import { InlineErrorNotice } from "../../shared/ErrorNotice";
import { insertIntoComposer } from "../composerInsertion";
import { BackBar, ChatAction, FileActionsMenu, PanelPage, copyText } from "./PanelParts";

function primaryPath(target: MediaInspectorTarget): string {
  return target.src ?? target.after ?? target.before ?? "";
}

function inspectorTitle(target: MediaInspectorTarget): string {
  if (target.label?.trim()) return target.label.trim();
  const path = primaryPath(target);
  return path ? attachmentPathName(path) : "Inspector";
}

export function MediaInspectorView({
  tabId,
  target,
  onBack,
}: {
  tabId: string;
  target: MediaInspectorTarget;
  onBack?: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const path = primaryPath(target);
  const name = inspectorTitle(target);
  const effectiveTabId = target.tabId ?? tabId;
  const fail = (failure: unknown) => setError(String(failure));

  const actions = path ? (
    <>
      {effectiveTabId && (
        <ChatAction
          label={`Ask about ${name}`}
          text="Ask"
          onClick={() => insertIntoComposer(effectiveTabId, { kind: "document", path })}
        />
      )}
      <FileActionsMenu
        items={[
          {
            label: `Reveal ${name}`,
            icon: <FolderOpen size={14} />,
            title: localArtifactOpeningAvailable(effectiveTabId)
              ? "Reveal in file manager"
              : "Revealing files is available only in the desktop app",
            disabled: !localArtifactOpeningAvailable(effectiveTabId),
            onClick: () => void openLocalArtifact(path).then(() => setError(null), fail),
          },
          {
            label: "Copy path",
            icon: <Link2 size={14} />,
            onClick: () => void copyText(path).catch(() => {}),
          },
        ]}
      />
    </>
  ) : null;

  const content = (
    <LocalArtifactScope tabId={effectiveTabId}>
      {target.kind === "model3d" && target.src && (
        <Model3dBlock
          key={`${target.src}:${target.clip ?? ""}`}
          src={target.src}
          poster={target.poster}
          clip={target.clip}
          label={target.label}
          meta={target.meta}
          pick={target.pick}
          source={target.source}
          inspector
          autoMount
        />
      )}
      {target.kind === "video" && target.src && (
        <VideoBlock
          key={target.src}
          src={target.src}
          poster={target.poster}
          label={target.label}
          meta={target.meta}
          pick={target.pick}
          source={target.source}
          inspector
        />
      )}
      {target.kind === "compare" && target.before && target.after && (
        <CompareBlock
          key={`${target.before}:${target.after}`}
          before={target.before}
          after={target.after}
          label={target.label}
          meta={target.meta}
          pick={target.pick}
          source={target.source}
          inspector
        />
      )}
    </LocalArtifactScope>
  );

  return (
    <PanelPage
      reader
      onBack={onBack}
      bar={onBack ? <BackBar path={path || name} onBack={onBack} actions={actions} /> : undefined}
    >
      {error && <InlineErrorNotice error={error} operation="inspecting this media" blocking />}
      <div data-testid="media-inspector-view" data-inspector-kind={target.kind}>
        {content}
      </div>
    </PanelPage>
  );
}
