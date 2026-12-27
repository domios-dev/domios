import { useId } from "react";
import { GripVertical, Plus, SquareDashed } from "lucide-react";
import type { Tab } from "../../lib/types";
import { useTabProvider } from "../../lib/useTabProvider";
import { TerminalIcon } from "../Icons";
import { ProviderGlyph } from "../ProviderGlyph";
import { Button } from "../shared/Button";
import type { EmptyPaneCandidate } from "./emptyMainPaneModel";
import "./emptyMainPane.css";
import { t } from "../../i18n";

export interface EmptyMainPaneProps {
  candidates: readonly EmptyPaneCandidate[];
  tabs: Readonly<Record<string, Tab | undefined>>;
  /** Opens a new tab; it becomes the active tab and fills this pane. */
  onOpenTab: () => void;
  /** Shows an existing tab in this pane. */
  onPlaceTab: (workspaceId: string, tabId: string) => void;
}

function PaneTabIcon({ tab }: { tab: Tab }) {
  const provider = useTabProvider(tab);
  return provider ? (
    <ProviderGlyph
      iconSvg={provider.iconSvg}
      fallbackIconSvg={provider.fallbackIconSvg}
      iconColor={provider.iconColor}
      iconHint={provider.iconHint}
      className="empty-main-pane-icon"
    />
  ) : (
    <TerminalIcon className="empty-main-pane-icon" />
  );
}

/** The main pane when nothing is in it: open a tab, pick one of this workspace's, or drop one. */
export function EmptyMainPane({ candidates, tabs, onOpenTab, onPlaceTab }: EmptyMainPaneProps) {
  const listLabelId = useId();
  const rows = candidates.flatMap((candidate) => {
    const tab = tabs[candidate.tabId];
    return tab ? [{ candidate, tab }] : [];
  });
  return (
    <section className="empty-main-pane" aria-label="No tab open" data-testid="empty-main-pane">
      <div className="empty-main-pane-card">
        <header className="empty-main-pane-head">
          <span className="empty-main-pane-mark" aria-hidden="true">
            <SquareDashed size={16} strokeWidth={1.75} />
          </span>
          <div>
            <h2>No tab open here</h2>
            <p>Open a new tab here or bring back one you have.</p>
          </div>
        </header>
        <Button variant="primary" className="empty-main-pane-open" onClick={onOpenTab} data-testid="empty-main-pane-open">
          <Plus size={14} aria-hidden="true" />
          Open a tab here
        </Button>
        {rows.length > 0 && (
          <div className="empty-main-pane-tabs">
            <p id={listLabelId} className="empty-main-pane-label">
              In this workspace
            </p>
            <ul aria-labelledby={listLabelId}>
              {rows.map(({ candidate, tab }) => {
                const title = tab.title || t("Untitled tab");
                return (
                  <li key={candidate.tabId}>
                    <button
                      type="button"
                      className="empty-main-pane-row"
                      aria-label={t("Show {title} here", { title })}
                      onClick={() => onPlaceTab(candidate.workspaceId, candidate.tabId)}
                    >
                      <PaneTabIcon tab={tab} />
                      <span className="empty-main-pane-title">{title}</span>
                      <span className="empty-main-pane-show" aria-hidden="true">
                        Show here
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <p className="empty-main-pane-hint">
          <GripVertical size={12} aria-hidden="true" />
          Or drag a tab or app here from the sidebar.
        </p>
      </div>
    </section>
  );
}
