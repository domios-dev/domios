import { AppWindow, Box, Film, Gamepad2, LayoutGrid, Sparkles } from "lucide-react";
import type { ActiveAppInstance } from "../../lib/workspaceApps";

interface AppIconProps {
  icon?: string | null;
  size?: number;
  className?: string;
}

export function AppIcon({ icon, size = 14, className }: AppIconProps) {
  const key = icon?.trim().toLowerCase() ?? "";
  const props = { size, strokeWidth: 1.65, className, "aria-hidden": true as const };
  switch (key) {
    case "gamepad":
      return <Gamepad2 {...props} />;
    case "box":
      return <Box {...props} />;
    case "film":
      return <Film {...props} />;
    case "sparkles":
      return <Sparkles {...props} />;
    case "layout":
      return <LayoutGrid {...props} />;
    default:
      return <AppWindow {...props} />;
  }
}

export function controllerTabLabel(
  app: Pick<ActiveAppInstance, "controller_tab_id" | "controller_tab_title">,
  tabTitles?: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!app.controller_tab_id) return null;
  const fromApp = app.controller_tab_title?.trim();
  if (fromApp) return fromApp;
  const fromMap = tabTitles?.[app.controller_tab_id]?.trim();
  if (fromMap) return fromMap;
  return "Agent";
}
