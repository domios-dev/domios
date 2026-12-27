import { useContext, useId, useState, type CSSProperties } from "react";
import { FlaskConical } from "lucide-react";
import type { ChatWallpaper } from "../../../gen/ChatWallpaper";
import type { AppConfig } from "../../lib/types";
import { appearanceError } from "../../lib/appearanceClient";
import { effectiveWallpaper, wallpaperRenderStyle, wallpaperSummary, wallpaperThumbnailIntensity } from "../../lib/chatWallpaper";
import { saveWallpaper } from "../../lib/chatWallpaperClient";
import { isLightColor } from "../../lib/themeCss";
import { MachineAppearanceContext, useWallpaperAsset } from "../../lib/useMachineAppearance";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { msg, t } from "../../i18n";

const choices = [
  ["none", msg("None")], ["dots", msg("Dots")], ["domios", msg("Domios")], ["space", msg("Space")], ["botanical", msg("Botanical")],
] as const;

export function QuickWallpaper({ config, onOpenLab }: { config: AppConfig; onOpenLab?(): void }) {
  const selected = useContext(MachineAppearanceContext);
  const remoteTarget = useSettingsRemoteTarget();
  const peerId = selected?.peerId ?? remoteTarget?.id;
  const theme = selected?.appearance.theme ?? config.theme;
  const wallpaper = (selected ? selected.appearance.wallpaper : config.chat_wallpaper) ?? undefined;
  const active = effectiveWallpaper(theme, wallpaper);
  const light = isLightColor(theme.background);
  const group = useId();
  const asset = useWallpaperAsset(peerId, wallpaper?.asset);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = selected?.ready ?? true;
  const style = (paper?: ChatWallpaper, url?: string, intensity?: number) => ({
    "--ct-bg": theme.background,
    "--ct-fg": theme.foreground,
    ...wallpaperRenderStyle(theme, paper, light, url, intensity),
  }) as CSSProperties;
  const choose = async (pattern: typeof choices[number][0]) => {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      const next = { background: { pattern } };
      await saveWallpaper(peerId, next);
      selected?.projectWallpaper(next);
    } catch (failure) {
      setError(appearanceError(failure));
    } finally {
      setBusy(false);
    }
  };
  // One settings row like Theme and Font: the tiles are the preview, and the last tile opens the Lab for the rest.
  return <div className="ct-quick-wallpaper">
    <div className="ct-quick-wallpaper__row">
      <span className="ct-quick-wallpaper__label" title={wallpaperSummary(theme, wallpaper)}>Wallpaper</span>
      <div role="radiogroup" aria-label="Quick wallpaper" className="ct-quick-wallpaper__choices">
        {choices.map(([pattern, label]) => {
          const translatedLabel = t(label);
          const checked = active.background.pattern === pattern;
          const background = checked ? active.background : { pattern };
          const sample = {
            ...(checked ? active : undefined),
            background: { ...background, scale: pattern === "dots" ? 20 : 110, opacity: 0.24 },
          };
          return <label key={pattern}>
            <input type="radio" name={group} className="sr-only" aria-label={translatedLabel} checked={checked} disabled={busy || !ready} onChange={() => void choose(pattern)} />
            <span className="ct-quick-wallpaper__thumb" aria-hidden="true">
              <span className="ct-chat-wallpaper" style={style(sample, checked ? asset?.url : undefined, wallpaperThumbnailIntensity(light))} />
            </span>
            {translatedLabel}
          </label>;
        })}
        {onOpenLab && <button type="button" className="ct-quick-wallpaper__more" onClick={onOpenLab}
          title="More patterns, colours, your own file, shadows and roundness in the Lab">
          <span className="ct-quick-wallpaper__thumb" aria-hidden="true"><FlaskConical size={16} /></span>
          <span>More</span>
        </button>}
      </div>
    </div>
    {error && <p role="alert" className="ct-appearance-error">{error}</p>}
  </div>;
}
