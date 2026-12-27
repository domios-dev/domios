import { useState, type RefObject } from "react";
import type { Tab } from "../../lib/types";
import { BusyState } from "../shared/BusyState";
import { KebabGlyph } from "../shared/RowMenuButton";
import { TAB_BAR_CONTROL_H } from "./tabBarConstants";
import { TabMenu } from "./TabMenu";
import type { TabMenuAction, TabMenuEntry } from "./tabMenuModel";
import { t } from "../../i18n";

interface TabActionsMenuProps {
  tab?: Tab;
  entries: TabMenuEntry[];
  busy: boolean;
  onAction: (action: TabMenuAction) => void;
  onOpen?: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

export function TabActionsMenu({ tab, entries, busy, onAction, onOpen, triggerRef }: TabActionsMenuProps) {
  const [open, setOpen] = useState(false);
  return (
    <TabMenu
      tab={tab}
      entries={entries}
      onAction={onAction}
      menuTestId="tab-actions-menu"
      className="inline-flex"
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpen?.();
      }}
      trigger={
        <button
          ref={triggerRef}
          type="button"
          data-testid="tab-actions-trigger"
          aria-label="Tab actions"
          aria-haspopup="menu"
          aria-expanded={open}
          title="Tab actions"
          className="ct-row-kebab"
          style={{ height: TAB_BAR_CONTROL_H, width: 20 }}
        >
          {busy ? <BusyState inline hideLabel label={t("Working")} phase="work" dotSize="micro" /> : <KebabGlyph />}
        </button>
      }
    />
  );
}
