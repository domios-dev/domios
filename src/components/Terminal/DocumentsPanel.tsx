import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useEffect, useRef, useState } from "react";
import { Box, ChevronDown, ChevronRight, Columns2, FileCode, FileText, Film, FolderOpen, Image, Table2, Volume2 } from "lucide-react";
import { CanvasGlyph, ChatBlockHostProvider, LocalArtifactScope, RichMarkdown, localArtifactOpeningAvailable, openLocalArtifact } from "@codeterm/chat-ui";
import { formatCompact } from "../../lib/formatCompact";
import { planSidePanelStore, usePlanSidePanelEntry } from "../Canvas/planSidePanelStore";
import type { ChatDocument } from "./chatDocuments";
import { chatDocumentsStore, useChatDocumentSnapshot, useChatDocuments } from "./chatDocumentsStore";
import { insertIntoComposer } from "./composerInsertion";
import { usePinnedBlocks, useTabChatBlockHost } from "./pinnedBlocks";
import { DocumentDetail } from "./tabPanel/DocumentDetail";
import { availableDocumentFilters, groupDocuments, type DocumentFilter, type DocumentGroupId } from "./tabPanel/documentGroups";
import { ChatAction, IconAction, PanelEmpty, PanelPage } from "./tabPanel/PanelParts";
import { PanelFileTree } from "./tabPanel/PanelFileTree";
import { buildPathTree } from "./tabPanel/pathTree";
import { resolveDetail, useTabPanelNavigation } from "./tabPanel/tabPanelNavigation";
import { t } from "../../i18n";

export function DocumentsButton({ tabId }: { tabId: string }) {
  const count = useChatDocuments(tabId).length + usePinnedBlocks(tabId).length;
  const entry = usePlanSidePanelEntry();
  if (!count) return null;
  const open = entry?.target.documentsTabId === tabId && entry.target.tabView !== "changes";
  return <button type="button" aria-label={t("Documents ({count})", { count })} aria-expanded={open} title={t("Documents ({count})", { count })}
    className="ct-bar-pill"
    onClick={() => open ? planSidePanelStore.close() : planSidePanelStore.open({ planId: "", documentsTabId: tabId })}>
    <FileText size={14} aria-hidden />{formatCompact(count)}
  </button>;
}

const DOCUMENT_ICON = { image: Image, audio: Volume2, video: Film, model3d: Box, compare: Columns2, page: FileCode, document: FileText, canvas: CanvasGlyph } as const;

function documentTitle(document: ChatDocument): string {
  return document.shownAt == null
    ? document.path
    : `${document.path}\n${t("Last shown: {time}", { time: new Date(document.shownAt).toLocaleString() })}`;
}

export function DocumentsView({ tabId, open, cwd, directDocument, onCloseDirect }: { tabId: string; open: boolean; cwd?: string | null; directDocument?: ChatDocument; onCloseDirect?: () => void }) {
  const { documents, home } = useChatDocumentSnapshot(tabId);
  useEffect(() => { if (open && tabId) void chatDocumentsStore.refresh(tabId); }, [tabId, open]);
  const [navigation, dispatch] = useTabPanelNavigation(tabId);
  const returnTo = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<DocumentFilter>("all");
  const [groupOpen, setGroupOpen] = useState<Partial<Record<DocumentGroupId, boolean>>>({});
  const detail = resolveDetail(navigation.documents.detail, documents.map((document) => document.path));
  const active = directDocument ?? documents.find((document) => document.path === detail);
  const back = () => {
    if (directDocument && onCloseDirect) {
      onCloseDirect();
      return;
    }
    returnTo.current = detail;
    dispatch({ type: "back", view: "documents" });
  };
  const pins = usePinnedBlocks(tabId);
  if (active) return <DocumentDetail key={active.path} tabId={tabId} document={active} cwd={cwd} home={home} onBack={back} />;
  if (!documents.length && !pins.length) return <PanelPage><PanelEmpty icon={FileText}>Documents the agent shows in this tab appear here.</PanelEmpty></PanelPage>;

  const filters = availableDocumentFilters(documents);
  const activeFilter: DocumentFilter = filter !== "all" && filters.some((option) => option.id === filter) ? filter : "all";
  const sections = groupDocuments(documents, { cwd, home, filter: activeFilter });

  const toggleGroup = (id: DocumentGroupId, currentlyOpen: boolean) => {
    setGroupOpen((current) => ({ ...current, [id]: !currentlyOpen }));
  };

  return <PanelPage>
    {error && <InlineErrorNotice error={error} operation="reading this document" blocking />}
    <PinnedBlocks tabId={tabId} pins={pins} />
    {filters.length > 2 && (
      <div role="toolbar" aria-label="Filter documents by type" className="tab-panel__doc-filters">
        {filters.map((option) => {
          const selected = activeFilter === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={selected}
              className="tab-panel__filter-chip"
              data-active={selected ? "true" : "false"}
              onClick={() => setFilter(option.id)}
            >
              <span>{option.label}</span>
              <span className="tab-panel__filter-count">{formatCompact(option.count)}</span>
            </button>
          );
        })}
      </div>
    )}
    {sections.map((section) => {
      const expanded = groupOpen[section.id] ?? !section.defaultCollapsed;
      const nodes = buildPathTree(section.items.map((item) => ({ id: item.document.path, path: item.treePath, item })));
      return (
        <section key={section.id} data-doc-group={section.id} className="tab-panel__doc-group">
          <button
            type="button"
            aria-expanded={expanded}
            className="tab-panel__doc-group-header"
            onClick={() => toggleGroup(section.id, expanded)}
          >
            {expanded ? <ChevronDown size={13} aria-hidden className="shrink-0 opacity-70" /> : <ChevronRight size={13} aria-hidden className="shrink-0 opacity-70" />}
            <span className="truncate">{section.label}</span>
            <span className="tab-panel__group-count">{formatCompact(section.items.length)}</span>
          </button>
          {expanded && (
            <PanelFileTree
              label={section.label}
              nodes={nodes}
              current={returnTo.current}
              onOpen={(node) => dispatch({ type: "open", view: "documents", id: node.id })}
              leaf={({ item }) => {
                const Icon = item.category === "tables" ? Table2 : (DOCUMENT_ICON[item.document.kind] ?? FileText);
                return {
                  label: t("Open {displayName}", { displayName: item.displayName }),
                  name: item.displayName,
                  title: documentTitle(item.document),
                  icon: <Icon size={13} aria-hidden className="shrink-0" />,
                  actions: <>
                    <IconAction label={t("Reveal {displayName}", { displayName: item.displayName })} title={localArtifactOpeningAvailable(tabId) ? t("Reveal in file manager") : t("Revealing files is available only in the desktop app")} disabled={!localArtifactOpeningAvailable(tabId)} icon={FolderOpen} onClick={() => void openLocalArtifact(item.document.path).then(() => setError(null), (failure: unknown) => setError(String(failure)))} />
                    <ChatAction compact label={t("Ask about {displayName}", { displayName: item.displayName })} text="Ask" onClick={() => insertIntoComposer(tabId, { kind: "document", path: item.document.path })} />
                  </>,
                };
              }}
            />
          )}
        </section>
      );
    })}
  </PanelPage>;
}

/** Pinned chat blocks stay live here: each re-reads its real state through the same block renderer as the chat. */
function PinnedBlocks({ tabId, pins }: { tabId: string; pins: readonly string[] }) {
  const host = useTabChatBlockHost(tabId);
  if (!pins.length) return null;
  return <section aria-label="Pinned blocks" data-testid="tab-panel-pinned" className="tab-panel__pinned">
    <LocalArtifactScope tabId={tabId}>
      <ChatBlockHostProvider value={host}>
        {pins.map((source) => <RichMarkdown key={source} text={source} />)}
      </ChatBlockHostProvider>
    </LocalArtifactScope>
  </section>;
}
