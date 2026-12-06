import {
  Activity,
  AudioLines,
  Bot,
  Cloud,
  Cpu,
  Database,
  Globe,
  Headphones,
  Layers,
  MessageSquare,
  Mic,
  Plug,
  Radio,
  Server,
  Sparkles,
  SquareTerminal,
  Volume2,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { sizeSvg } from "../Extensions/PluginIcon";

const TRAY_ICONS: Readonly<Record<string, LucideIcon>> = {
  activity: Activity,
  "audio-lines": AudioLines,
  audio: AudioLines,
  waveform: AudioLines,
  bot: Bot,
  cloud: Cloud,
  cpu: Cpu,
  chip: Cpu,
  gpu: Cpu,
  database: Database,
  globe: Globe,
  headphones: Headphones,
  layers: Layers,
  "message-square": MessageSquare,
  mic: Mic,
  microphone: Mic,
  plug: Plug,
  radio: Radio,
  server: Server,
  sparkles: Sparkles,
  terminal: SquareTerminal,
  volume: Volume2,
  zap: Zap,
};

export interface PluginTrayIconInput {
  icon?: string | null;
  iconSvg?: string | null;
  iconColor?: string | null;
}

export function PluginTrayIcon({ entry, size = 14 }: { entry: PluginTrayIconInput; size?: number }) {
  const token = entry.icon?.trim().toLowerCase();
  const Icon = token ? TRAY_ICONS[token] : undefined;
  if (Icon) {
    return <Icon size={size} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (entry.iconSvg) {
    return (
      <span
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          color: entry.iconColor ?? "currentColor",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
        dangerouslySetInnerHTML={{ __html: sizeSvg(entry.iconSvg, size) }}
      />
    );
  }
  return <Plug size={size} strokeWidth={1.75} aria-hidden="true" />;
}
