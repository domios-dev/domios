import { isConciergeTab, isReadOnlyTab } from "../../lib/tabInputPolicy";
import type { Tab } from "../../lib/types";
import type { ReactNode } from "react";
import { composerVisible, type ChatBodyView } from "./chatBodyVisibility";
import { ProviderUpdateBubble } from "./ProviderUpdateBubble";
import { LockedComposer } from "../billing/LockedComposer";
import { lockedView, type LockedView } from "../billing/freeLimitModel";
import { ComposerDock } from "./ComposerDock";
import { ComposerQueueTray } from "./ComposerQueueTray";
import { ChatStatusContent } from "./ChatStatusScope";
import { ChatStatusStrip } from "./ChatStatusStrip";
import { ComposerSignInSurface, useComposerSignInOverlay } from "./ComposerSignInSurface";

export function ChatComposerSurface({ view, children, above, signInOverlay, providerId, tabId, tab, turnInProgress, active = true, lock = lockedView("agent.tabs", tab), limitUntil, queueEditable = false }: { view: ChatBodyView; children: ReactNode; above?: ReactNode; signInOverlay?: ReactNode; providerId?: string; tabId?: string; tab?: Pick<Tab, "role_profile" | "locked" | "neighbor_authority"> | null; turnInProgress?: boolean; active?: boolean; lock?: LockedView; limitUntil?: number; queueEditable?: boolean }) {
  const runtimeSignInOverlay = useComposerSignInOverlay();
  const overlay = signInOverlay ?? runtimeSignInOverlay;
  if (isConciergeTab(tab)) return <div data-composer-height-surface className="shrink-0"><div role="group" aria-label="Concierge management" className="ct-chat-bottom-bar shrink-0"><ChatStatusStrip tabId={tabId} />{above && <ChatStatusContent>{above}</ChatStatusContent>}<ComposerSignInSurface overlay={overlay}>{children}</ComposerSignInSurface></div></div>;
  if (isReadOnlyTab(tab)) return <div data-composer-height-surface className="shrink-0"><div className="ct-chat-bottom-bar shrink-0"><ChatStatusStrip tabId={tabId} />{above && <ChatStatusContent>{above}</ChatStatusContent>}
    <ComposerSignInSurface overlay={overlay}>
    <ComposerDock mode="floating">
      <div role="status" className="ct-composer-card">
        <div className="ct-composer-row flex items-center justify-center px-3.5 text-center font-[family-name:var(--ct-font-ui)] text-[length:var(--ct-capsule-font-size)] leading-[var(--ct-capsule-line-height)] text-[var(--ct-muted-fg)]">
          Curator round, read-only
        </div>
      </div>
    </ComposerDock>
    </ComposerSignInSurface>
  </div></div>;
  if (lock.locked) return <LockedComposer view={lock} />;
  return composerVisible(view) ? <div data-composer-height-surface className="shrink-0">
    {providerId && <ProviderUpdateBubble providerId={providerId} callerTabId={tabId} turnInProgress={turnInProgress} singleInstance active={active} />}
    {tabId && limitUntil != null && <ComposerQueueTray tabId={tabId} items={[]} editable={queueEditable && active} limitUntil={limitUntil} />}
    <div role="group" aria-label="Message composer" className="ct-chat-bottom-bar"><ChatStatusStrip tabId={tabId} />{above && <ChatStatusContent>{above}</ChatStatusContent>}<ComposerSignInSurface overlay={overlay}>{children}</ComposerSignInSurface></div>
  </div> : null;
}
