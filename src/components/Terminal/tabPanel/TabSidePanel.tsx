import type { ComponentProps, RefObject } from "react";
import type { MediaInspectorTarget } from "../../../../packages/chat-ui/src/blocks/mediaInspector";
import { formatCompact, formatExact } from "../../../lib/formatCompact";
import { planSidePanelStore } from "../../Canvas/planSidePanelStore";
import { SidePanelFrame } from "../../Canvas/planView/SidePanelFrame";
import type { PresenceState } from "../../Canvas/usePresence";
import { Segmented } from "../../shared/Segmented";
import { useChatChanges } from "../chatChangesStore";
import type { ChatDocument } from "../chatDocuments";
import { useChatDocuments } from "../chatDocumentsStore";
import { ChangesView } from "../ChangesPanel";
import { DocumentsView } from "../DocumentsPanel";
import { MediaInspectorView } from "./MediaInspectorView";
import type { TabPanelView } from "./tabPanelNavigation";

type SidePanelView = TabPanelView | "inspector";
const VIEW_LABEL: Record<SidePanelView, string> = { documents: "Documents", changes: "Changes", inspector: "Inspector" };

function TabPanelSwitch({ tabId, view }: { tabId: string; view: TabPanelView }) {
  const counts: Record<TabPanelView, number> = { documents: useChatDocuments(tabId).length, changes: useChatChanges(tabId).cumulative.length };
  return <div className="tab-panel__switch">
    <Segmented aria-label="Side panel view" value={view} height={28}
      options={(["documents", "changes"] as const).map((value) => ({
        value, label: VIEW_LABEL[value], title: `${VIEW_LABEL[value]} (${formatExact(counts[value])})`,
        count: counts[value] ? formatCompact(counts[value]) : undefined,
      }))}
      onChange={(next) => planSidePanelStore.open({ planId: "", documentsTabId: tabId, tabView: next })} />
  </div>;
}

type TabContentProps = {
  tabId: string; view: SidePanelView; mediaInspector?: MediaInspectorTarget; directDocument?: ChatDocument; cwd?: string | null;
  panelRef: RefObject<HTMLElement | null>; state: PresenceState; onClose: () => void;
};

export function TabSidePanel(props: TabContentProps | ComponentProps<typeof SidePanelFrame>) {
  if (!("tabId" in props)) return <SidePanelFrame {...props} />;
  const { tabId, view, mediaInspector, directDocument, cwd, panelRef, state, onClose } = props;
  if (view === "inspector" && mediaInspector) {
    const label = mediaInspector.label?.trim() || "Inspector";
    return (
      <SidePanelFrame
        panelRef={panelRef}
        state={state}
        label={label}
        closeLabel="Close side panel"
        onClose={onClose}
        contentKey={`inspector:${tabId}:${mediaInspector.kind}:${mediaInspector.src ?? mediaInspector.after ?? ""}`}
        data-testid="tab-side-panel"
        data-view="inspector"
        title={tabId ? <TabPanelSwitch tabId={tabId} view="documents" /> : <span className="truncate text-xs font-medium">{label}</span>}
      >
        <MediaInspectorView
          tabId={tabId}
          target={mediaInspector}
          onBack={tabId ? () => planSidePanelStore.open({ planId: "", documentsTabId: tabId, tabView: "documents" }) : undefined}
        />
      </SidePanelFrame>
    );
  }
  const activeView: TabPanelView = view === "changes" ? "changes" : "documents";
  const closeDirect = directDocument
    ? () => {
        if (tabId) planSidePanelStore.open({ planId: "", documentsTabId: tabId, tabView: "documents" });
        else onClose();
      }
    : undefined;
  return <SidePanelFrame panelRef={panelRef} state={state} label={directDocument?.name || VIEW_LABEL[activeView]} closeLabel="Close side panel" onClose={onClose} contentKey={directDocument ? `doc:${tabId}:${directDocument.path}` : tabId}
    data-testid="tab-side-panel" data-view={activeView} title={tabId ? <TabPanelSwitch tabId={tabId} view={activeView} /> : <span className="truncate text-xs font-medium">{directDocument?.name || VIEW_LABEL[activeView]}</span>}>
    {activeView === "changes" ? <ChangesView tabId={tabId} cwd={cwd} /> : <DocumentsView tabId={tabId} open={state !== "closing"} cwd={cwd} directDocument={directDocument} onCloseDirect={closeDirect} />}
  </SidePanelFrame>;
}
