import { LayoutGrid } from "lucide-react";
import { requestStoreSection } from "../Extensions/ExtensionsView";
import { UI_TRAY_BTN } from "../shared/design";

/** The titlebar's grid button opens the store on Apps, its first section. */
export function ExtensionsTray({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      data-testid="titlebar-extensions"
      onClick={() => { requestStoreSection("apps"); onOpen(); }}
      title="Apps"
      aria-label="Apps"
      className={UI_TRAY_BTN}
    >
      <LayoutGrid size={14} />
    </button>
  );
}
