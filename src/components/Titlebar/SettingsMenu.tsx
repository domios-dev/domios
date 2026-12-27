import { useState, type ReactNode, type Ref } from "react";
import { UpdateTray } from "./UpdateTray";
import { GearIcon } from "../Icons";
import { Ellipsis, BarChart3, LayoutGrid, Puzzle } from "lucide-react";
import { DropdownMenu, type DropdownMenuEntry } from "../shared/DropdownMenu";
import { UI_TRAY_BTN } from "../shared/design";
import { SETTINGS_SECTIONS, type SectionId } from "../Settings/sections";
import { usePwaInstallOffer } from "../../lib/pwaInstallOffer";
import { t } from "../../i18n";

interface SettingsMenuProps {
  onOpenSection?: (section?: SectionId) => void;
  onOpenStore?: (section: "apps" | "plugins") => void;
  onToggleAnalytics?: () => void;
  overflowActions?: DropdownMenuEntry[];
  triggerRef?: Ref<HTMLButtonElement>;
  /** Sits between the gear and the update control, e.g. the account circle. */
  afterGear?: ReactNode;
}

/**
 * Gear button in the titlebar tray that opens the settings menu.
 * Each row deep-links into the full settings panel at that section.
 */
export function SettingsMenu({ onOpenSection, onOpenStore, onToggleAnalytics, afterGear, overflowActions, triggerRef }: SettingsMenuProps) {
  const [open, setOpen] = useState(false);
  const installOffer = usePwaInstallOffer();
  const quickTools: DropdownMenuEntry[] = [];
  if (onOpenStore) {
    quickTools.push(
      {
        label: t("Apps"),
        description: t("Apps for General, teams, and agents"),
        icon: <LayoutGrid size={14} />,
        onClick: () => onOpenStore("apps"),
        "data-testid": "settings-menu-apps",
      },
      {
        label: t("Plugins"),
        description: t("Extensions, providers, and channels"),
        icon: <Puzzle size={14} />,
        onClick: () => onOpenStore("plugins"),
        "data-testid": "settings-menu-plugins",
      },
    );
  }
  if (onToggleAnalytics) {
    quickTools.push({
      label: t("Analytics"),
      description: t("Usage, activity, and telemetry"),
      icon: <BarChart3 size={14} />,
      onClick: onToggleAnalytics,
      "data-testid": "settings-menu-analytics",
    });
  }
  const settings: DropdownMenuEntry[] = onOpenSection ? [
    ...SETTINGS_SECTIONS.map((s) => {
      const Icon = s.icon;
      return {
        label: t(s.label),
        description: t(s.desc),
        icon: <Icon size={14} />,
        onClick: () => onOpenSection(s.id),
        "data-testid": `settings-menu-${s.id}`,
      };
    }),
    ...(quickTools.length > 0 ? [{ separator: true, key: "settings-quick-tools" } as DropdownMenuEntry, ...quickTools] : []),
  ] : quickTools;
  if (installOffer) {
    if (settings.length) settings.push({ separator: true, key: "pwa-install" });
    settings.push(installOffer.kind === "prompt"
      ? { label: t("Install Domios"), description: installOffer.description, onClick: () => void installOffer.install?.(), "data-testid": "settings-menu-install-domios" }
      : { label: t("Add to Home Screen"), description: installOffer.description, unavailable: true, "data-testid": "settings-menu-install-domios" });
    settings.push({ label: t("Do not show again"), onClick: installOffer.dismiss, "data-testid": "settings-menu-dismiss-install" });
  }
  const mobile = overflowActions !== undefined;
  const menuLabel = mobile ? t("More actions") : t("Settings");
  const items: DropdownMenuEntry[] = overflowActions && settings.length
    ? [...overflowActions, { label: t("Settings"), icon: <GearIcon size={14} />, submenu: { label: t("Settings"), items: settings } }]
    : overflowActions ?? settings;

  const gear = (className: string) => (
    <DropdownMenu
      items={items}
      menuLabel={menuLabel}
      menuTestId="settings-menu"
      onOpenChange={setOpen}
      className="flex"
      trigger={
        <button
          ref={triggerRef}
          type="button"
          data-testid="titlebar-settings"
          title={menuLabel}
          aria-label={menuLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          className={className}
        >
          {mobile ? <Ellipsis size={16} aria-hidden /> : <GearIcon size={15} className={open ? "rotate-45 transition-transform" : "transition-transform"} />}
        </button>
      }
    />
  );

  return <div className="flex items-center gap-1">
    {gear(`${UI_TRAY_BTN} ${open ? "bg-[var(--ct-hover)] text-[var(--ct-fg)]" : ""}`)}
    {afterGear}
    {onOpenSection && <UpdateTray />}
  </div>;
}
