import { useId } from "react";
import { Plus } from "lucide-react";
import type { Tab } from "../../lib/types";
import { useTabProvider } from "../../lib/useTabProvider";
import { TerminalIcon } from "../Icons";
import { ProviderGlyph } from "../ProviderGlyph";
import { Button } from "../shared/Button";
import type { EmptyPaneCandidate } from "./emptyMainPaneModel";
import "./emptyMainPane.css";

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
    <section className="empty-main-pane" aria-label="Empty pane" data-testid="empty-main-pane">
      <div className="empty-main-pane-body">
        <Button variant="accent" className="empty-main-pane-open" onClick={onOpenTab} data-testid="empty-main-pane-open">
          <Plus size={14} aria-hidden="true" />
          Open a tab here
        </Button>
        {rows.length > 0 && (
          <div className="empty-main-pane-tabs">
            <p id={listLabelId} className="empty-main-pane-label">
              Or show one of this workspace’s tabs
            </p>
            <ul aria-labelledby={listLabelId}>
              {rows.map(({ candidate, tab }) => (
                <li key={candidate.tabId}>
                  <button
                    type="button"
                    className="empty-main-pane-row"
                    onClick={() => onPlaceTab(candidate.workspaceId, candidate.tabId)}
                  >
                    <PaneTabIcon tab={tab} />
                    <span className="empty-main-pane-title">{tab.title || "Untitled tab"}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="empty-main-pane-hint">Or drag a tab or app here from the sidebar.</p>
      </div>
    </section>
  );
}
