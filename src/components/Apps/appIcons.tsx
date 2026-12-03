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
import type { ActiveAppInstance } from "../../lib/workspaceApps";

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
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.65}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={className}
          aria-hidden="true"
        >
          <rect x="3" y="3" width="9.5" height="7.5" rx="2" />
          <circle cx="18" cy="6.75" r="2.75" />
          <rect x="3" y="14" width="6" height="7" rx="1.75" />
          <rect x="12.5" y="13" width="8.5" height="8" rx="2" />
        </svg>
      );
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
  return "Agent";
}
