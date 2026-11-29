import {
  AudioLines,
  BarChart3,
  Gem,
  GitBranch,
  Globe,
  KeyRound,
  Layers,
  Mic,
  Plug,
  Send,
  Sparkles,
} from "lucide-react";
import { isMonochromePluginMark, monogramFor } from "./storeModel";

export interface PluginIconData {
  id?: string | null;
  displayName?: string | null;
  icon_svg?: string | null;
  icon_color?: string | null;
}

const LIGHT_ONLY_FILL = /\b(fill|stroke)\s*=\s*["'](#fff(?:fff)?|white|#e5e7eb|#f3f4f6|#f9fafb)["']/gi;

export function sizeSvg(svg: string, size: number, monochrome = false): string {
  let s = svg.replace(/<svg/, `<svg aria-hidden="true" width="${size}" height="${size}"`);
  if (!/viewBox=/.test(s)) s = s.replace(/<svg/, '<svg viewBox="0 0 24 24"');
  if (monochrome) {
    s = s.replace(LIGHT_ONLY_FILL, '$1="currentColor"');
  }
  return s;
}

function knownPluginMark(id: string | null | undefined, size: number) {
  const props = { size, strokeWidth: 1.75, "aria-hidden": true as const, style: { color: "currentColor" } };
  switch (id?.trim().toLowerCase()) {
    case "analytics":
      return <BarChart3 {...props} />;
    case "browser":
      return <Globe {...props} />;
    case "git":
      return <GitBranch {...props} />;
    case "transcriber":
    case "dictation":
      return <Mic {...props} />;
    case "lark":
      return <AudioLines {...props} />;
    case "bitwarden":
      return <KeyRound {...props} />;
    case "chat-preprocessor":
      return <Sparkles {...props} />;
    case "telegram":
    case "telegram-client":
      return <Send {...props} />;
    case "linear":
      return <Layers {...props} />;
    case "pebble":
      return <Gem {...props} />;
    case "acp":
      return <Plug {...props} />;
    default:
      return null;
  }
}

export function PluginIcon({ plugin, size = 18 }: { plugin: PluginIconData; size?: number }) {
  if (plugin.icon_svg) {
    const monochrome = isMonochromePluginMark(plugin.id);
    const color = monochrome ? "var(--ct-fg)" : (plugin.icon_color ?? "currentColor");
    return (
      <span
        aria-hidden="true"
        data-monochrome-mark={monochrome ? "true" : undefined}
        style={{ width: size, height: size, color, display: "inline-flex" }}
        dangerouslySetInnerHTML={{ __html: sizeSvg(plugin.icon_svg, size, monochrome) }}
      />
    );
  }
  const mark = knownPluginMark(plugin.id, size);
  if (mark) return mark;
  const letter = monogramFor(plugin.displayName || plugin.id || "");
  const fontSize = Math.max(12, Math.round(size * 0.7));
  return (
    <span
      aria-hidden="true"
      className="store-icon-monogram"
      style={{ fontSize, fontWeight: 600, lineHeight: 1 }}
    >
      {letter}
    </span>
  );
}
