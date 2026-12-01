import { LayoutGrid } from "lucide-react";
import { selectExtension } from "./extensionsTrayLogic";
import { UI_TRAY_BTN } from "../shared/design";

export function ExtensionsTray({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      data-testid="titlebar-extensions"
      onClick={() => selectExtension(null, onOpen)}
      title="Plugins"
      aria-label="Plugins"
      className={UI_TRAY_BTN}
    >
      <LayoutGrid size={14} />
    </button>
  );
}
