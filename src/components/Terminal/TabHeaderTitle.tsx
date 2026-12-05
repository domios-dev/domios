import { useState } from "react";
import { Bot } from "lucide-react";
import { roleKindLabel } from "../../lib/roleKind";
import { localInstanceLabel } from "../../lib/localInstanceName";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { remoteMachineName } from "../../lib/remoteChatState";
import type { RestoreStageView } from "../../lib/restoreStageView";
import { useAccountMachineNames, useMeshMachineChoices, useMeshPeerName } from "../../lib/useMeshMachineIdentities";
import type { Tab } from "../../lib/types";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { BrandMark } from "../brand/BrandMark";
import { useDeferredPresence } from "../shared/DeferredPresence";
import { roleShieldLabel } from "../Sidebar/orchestrationSections";
import { ptyPromptStatusBadge } from "../../lib/ptyStartupPromptState";
import { usePtyStartupPromptState } from "../../lib/ptyStartupPromptStore";

export function TabHeaderTitle({ tab, restore }: { tab: Tab; restore?: RestoreStageView | null }) {
  const peerId = parseCompositeTabId(tab.id)?.peerId ?? tab.remote_peer_id;
  const peerName = useMeshPeerName(peerId);
  const accountNames = useAccountMachineNames();
  const { local_instance_name, peers, installations } = useMeshMachineChoices();
  const hasOtherMachines = peers?.length || installations?.some(installation => installation.active) || accountNames.peers.size;
  const machine = peerId
    ? remoteMachineName(peerId, peerName, tab.remote_peer_name)
    : hasOtherMachines ? accountNames.local ?? local_instance_name ?? localInstanceLabel() : null;
  const name = displayTitleForTab(tab);
  const role = roleShieldLabel(tab) ?? roleKindLabel(tab) ?? "Agent";
  const ptyPrompt = usePtyStartupPromptState(tab.id);
  const promptBadge = ptyPromptStatusBadge(ptyPrompt);
  const restoringLabel = !promptBadge && restore?.phase === "restoring" ? restore.label : null;
  const [retainedLabel, setRetainedLabel] = useState<string | null>(restoringLabel);
  if (restoringLabel && restoringLabel !== retainedLabel) setRetainedLabel(restoringLabel);
  const { phase, onAnimationStart, onAnimationEnd } = useDeferredPresence(Boolean(restoringLabel));
  const activeLabel = restoringLabel ?? retainedLabel;
  const restoringRevealed = phase === "entering" || phase === "visible" || phase === "exiting";
  const settledSubtitle = machine ? `${role} · ${machine}` : role;

  return (
    <div className="ct-tab-header-title">
      <Bot className="ct-tab-header-title__glyph" size={14} aria-hidden="true" />
      <span className="ct-tab-header-title__name" title={name}>{name}</span>
      <span
        className="ct-tab-header-title__subtitle"
        data-pty-prompt={promptBadge ? "true" : undefined}
        data-restoring={promptBadge || phase === "hidden" ? undefined : restoringRevealed ? "true" : "waiting"}
      >
        {promptBadge ? (
          <span
            className="inline-flex items-center gap-1.5"
            role={promptBadge.kind === "failed" ? "alert" : "status"}
            aria-live="polite"
            data-testid="tab-header-pty-prompt-status"
          >
            <span
              aria-hidden="true"
              className="inline-block shrink-0 rounded-full"
              style={{
                width: 7,
                height: 7,
                background: promptBadge.kind === "failed" ? "var(--ct-err, #ff7b72)" : "var(--ct-warn, #d29922)",
              }}
            />
            <span>{promptBadge.label}</span>
          </span>
        ) : phase === "hidden" ? settledSubtitle : (
          <>
            {!restoringRevealed && <span className="ct-tab-header-title__settled">{settledSubtitle}</span>}
            <span
              className="ct-deferred-presence ct-tab-header-title__restoring-presence"
              data-phase={phase}
              aria-hidden={!restoringLabel || !restoringRevealed || undefined}
              style={{ pointerEvents: restoringLabel && restoringRevealed ? undefined : "none" }}
              onAnimationStart={onAnimationStart}
              onAnimationEnd={onAnimationEnd}
            >
              <span className="ct-tab-header-title__role">{`${role} · `}</span>
              <span
                className="ct-tab-header-title__restoring"
                role="status"
                aria-live="polite"
                aria-label={activeLabel ?? undefined}
              >
                <span className="ct-busy-brand" aria-hidden="true" data-active="true">
                  <BrandMark size={14} />
                </span>
                <span>{activeLabel}</span>
              </span>
            </span>
          </>
        )}
      </span>
    </div>
  );
}
