import {
  AppWindow,
  AudioLines,
  BarChart3,
  Bot,
  Box,
  Code2,
  Compass,
  Cpu,
  Database,
  Film,
  Folder,
  Gamepad2,
  GitBranch,
  Globe,
  Headphones,
  Layers,
  LayoutGrid,
  Monitor,
  Music,
  Palette,
  Radio,
  Rocket,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Users,
  Video,
  Wrench,
  Zap,
} from "lucide-react";
import { CanvasGlyph } from "@codeterm/chat-ui";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { t } from "../../i18n";

interface AppIconProps {
  icon?: string | null;
  size?: number;
  className?: string;
}

export const APP_ICON_KEYS = [
  "box",
  "gamepad",
  "film",
  "music",
  "sparkles",
  "canvas",
  "layout",
  "monitor",
  "git",
  "globe",
  "terminal",
  "code",
  "chart",
  "sliders",
  "layers",
  "cpu",
  "database",
  "palette",
  "wrench",
  "bot",
  "users",
  "shield",
  "rocket",
  "compass",
  "radio",
  "video",
  "headphones",
  "folder",
  "zap",
  "audio-lines",
] as const;

export type AppIconKey = (typeof APP_ICON_KEYS)[number];

export function AppIcon({ icon, size = 14, className }: AppIconProps) {
  const key = icon?.trim().toLowerCase() ?? "";
  const props = { size, strokeWidth: 1.65, className, "aria-hidden": true as const };
  switch (key) {
    case "box":
      return <Box {...props} />;
    case "gamepad":
      return <Gamepad2 {...props} />;
    case "film":
      return <Film {...props} />;
    case "music":
      return <Music {...props} />;
    case "sparkles":
      return <Sparkles {...props} />;
    case "canvas":
      return <CanvasGlyph {...props} />;
    case "layout":
      return <LayoutGrid {...props} />;
    case "monitor":
      return <Monitor {...props} />;
    case "git":
      return <GitBranch {...props} />;
    case "globe":
      return <Globe {...props} />;
    case "terminal":
      return <Terminal {...props} />;
    case "code":
      return <Code2 {...props} />;
    case "chart":
      return <BarChart3 {...props} />;
    case "sliders":
      return <SlidersHorizontal {...props} />;
    case "layers":
      return <Layers {...props} />;
    case "cpu":
      return <Cpu {...props} />;
    case "database":
      return <Database {...props} />;
    case "palette":
      return <Palette {...props} />;
    case "wrench":
      return <Wrench {...props} />;
    case "bot":
      return <Bot {...props} />;
    case "users":
      return <Users {...props} />;
    case "shield":
      return <Shield {...props} />;
    case "rocket":
      return <Rocket {...props} />;
    case "compass":
      return <Compass {...props} />;
    case "radio":
      return <Radio {...props} />;
    case "video":
      return <Video {...props} />;
    case "headphones":
      return <Headphones {...props} />;
    case "folder":
      return <Folder {...props} />;
    case "zap":
      return <Zap {...props} />;
    case "audio-lines":
      return <AudioLines {...props} />;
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
  return t("Agent");
}
