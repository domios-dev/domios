import { Scan } from "lucide-react";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { PointAndAsk } from "../shared/areaAsk/PointAndAsk";
import { SnipFrame, SnipOverlay } from "../shared/areaAsk/SnipOverlay";
import type { WorkspaceAppAreaAskState } from "./useWorkspaceAppAreaAsk";
import { appAskButtonLabel, appAskContextLine } from "./workspaceAppAskModel";
import { appAskNoTargetNotice } from "./workspaceAppAskPeer";
import { msg, t } from "../../i18n";

export const APP_AREA_ASK_CHIP_HINT = msg("Drag to select an area");
export const APP_AREA_ASK_CHIP_HINT_COMPACT = msg("Select an area");

export interface WorkspaceAppAskButtonProps {
  ask: WorkspaceAppAreaAskState;
  compact: boolean;
  onBeforeToggle?: () => void;
}

export function WorkspaceAppAskButton({ ask, compact, onBeforeToggle }: WorkspaceAppAskButtonProps) {
  const label = appAskButtonLabel();
  return (
    <button
      ref={ask.askButtonRef}
      type="button"
      data-testid="workspace-app-ask-btn"
      className={
        compact
          ? `workspace-app-ask-btn is-compact${ask.active ? " is-active" : ""}`
          : `workspace-app-ask-btn${ask.active ? " is-active" : ""}`
      }
      aria-label={label}
      aria-pressed={ask.active}
      title={label}
      disabled={ask.phase === "capturing" || ask.sending}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => {
        onBeforeToggle?.();
        ask.toggleAsk();
      }}
    >
      <Scan size={compact ? 13 : 14} strokeWidth={1.8} aria-hidden="true" />
      {!compact && <span>Ask</span>}
    </button>
  );
}

export interface WorkspaceAppAreaAskLayerProps {
  app: Pick<ActiveAppInstance, "title">;
  ask: WorkspaceAppAreaAskState;
  onError: (message: string) => void;
}

export function WorkspaceAppAreaAskLayer({ app, ask, onError }: WorkspaceAppAreaAskLayerProps) {
  if (ask.phase === "selecting") {
    return (
      <SnipOverlay
        hint={t(APP_AREA_ASK_CHIP_HINT)}
        compactHint={t(APP_AREA_ASK_CHIP_HINT_COMPACT)}
        cancelLabel={t("Cancel")}
        onFinish={ask.handleSnipFinish}
        onCancel={() => ask.cancelAsk({ restoreFocus: true })}
      />
    );
  }

  if (ask.phase !== "composing" || !ask.draft) return null;

  const { draft, targetResolution, activeTarget } = ask;
  const unowned = targetResolution.status === "unowned";
  const generalFallback = unowned ? targetResolution.generalFallback : null;
  const context = appAskContextLine(app, draft.region, draft.elements.length);
  const image = draft.imageKept && draft.screenshot
    ? { thumbnail: draft.screenshot.thumbnail }
    : null;

  const ownerNotice = unowned ? (
    <div className="ct-surface-ask__notice" role="status" data-testid="workspace-app-ask-unowned">
      {draft.useGeneral && generalFallback ? (
        <span>{t("No agent owns this app · Sending to {target}", { target: generalFallback.label })}</span>
      ) : generalFallback ? (
        <>
          <span>No agent owns this app.</span>
          <button
            type="button"
            data-testid="workspace-app-ask-use-general"
            className="ct-surface-ask__notice-action"
            onClick={ask.handleUseGeneral}
          >
            {t("Ask {target}", { target: generalFallback.label })}
          </button>
        </>
      ) : (
        <span>{appAskNoTargetNotice(draft.peer)}</span>
      )}
    </div>
  ) : null;

  const captureNotice =
    draft.screenshotNote && !image ? (
      <div className="ct-surface-ask__notice" role="status" data-testid="workspace-app-ask-no-screenshot">
        <span>{draft.screenshotNote}</span>
      </div>
    ) : null;

  const headerNotice =
    ownerNotice || captureNotice ? (
      <>
        {ownerNotice}
        {captureNotice}
      </>
    ) : undefined;

  const placeholder = activeTarget
    ? t("Ask {target} about this area", { target: activeTarget.label })
    : generalFallback
      ? t("Choose Ask {target} above to send", { target: generalFallback.label })
      : t("No agent available for this app");

  return (
    <>
      <div
        aria-hidden="true"
        data-testid="workspace-app-ask-shield"
        className="workspace-app-ask-shield"
      />
      <SnipFrame frame={draft.frame} />
      <PointAndAsk
        owner={activeTarget?.label ?? ""}
        subject={{
          kind: "area",
          context,
          image,
          onRemoveImage: ask.handleRemoveImage,
        }}
        position={draft.position}
        sending={ask.sending}
        sendDisabled={!activeTarget}
        placeholder={placeholder}
        headerNotice={headerNotice}
        stageSelector=".workspace-app-iframe-wrap"
        canvasSelector=".workspace-app-ask-shield"
        onSend={ask.handleSend}
        onCancel={() => ask.cancelAsk({ restoreFocus: true })}
        onError={(message) => onError(t("Voice note failed: {message}", { message }))}
      />
    </>
  );
}
