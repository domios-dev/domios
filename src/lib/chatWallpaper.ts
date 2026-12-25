import type { ChatBackground } from "../../gen/ChatBackground";
import type { ChatPattern } from "../../gen/ChatPattern";
import type { ChatWallpaper } from "../../gen/ChatWallpaper";
import type { WallpaperFill } from "../../gen/WallpaperFill";
import type { WallpaperFillPreset } from "../../gen/WallpaperFillPreset";
import type { WallpaperPalette } from "../../gen/WallpaperPalette";
import { chatBackgroundToCSS, chatPatternTile, DOODLE_OPACITY, DOT_OPACITY } from "./chatBackgroundCss";
import { isLightColor } from "./themeCss";
import type { ThemeConfig } from "./types";
import { msg, t } from "../i18n";

export const WALLPAPER_PATTERNS = [
  { id: "none", label: msg("None") },
  { id: "dots", label: msg("Dots") },
  { id: "domios", label: msg("Domios"), art: new URL("../assets/chat-wallpapers/domios-domios.svg", import.meta.url).href, sample: "aurora" },
  { id: "doodles", label: msg("Agents"), art: new URL("../assets/chat-wallpapers/domios-agents.svg", import.meta.url).href, sample: "ocean" },
  { id: "space", label: msg("Space"), art: new URL("../assets/chat-wallpapers/domios-space.svg", import.meta.url).href, sample: "aurora" },
  { id: "math", label: msg("Math & code"), art: new URL("../assets/chat-wallpapers/domios-math.svg", import.meta.url).href, sample: "ember" },
  { id: "botanical", label: msg("Botanical"), art: new URL("../assets/chat-wallpapers/domios-botanical.svg", import.meta.url).href, sample: "aurora" },
  { id: "retro", label: msg("Retro games"), art: new URL("../assets/chat-wallpapers/domios-retro.svg", import.meta.url).href, sample: "ocean" },
  { id: "geometry", label: msg("Geometry"), art: new URL("../assets/chat-wallpapers/domios-geometry.svg", import.meta.url).href, sample: "sunset" },
  { id: "sketch", label: msg("Sketchbook"), art: new URL("../assets/chat-wallpapers/domios-sketch.svg", import.meta.url).href, sample: "orchid" },
  { id: "circuits", label: msg("Circuits"), art: new URL("../assets/chat-wallpapers/domios-circuits.svg", import.meta.url).href, sample: "ember" },
] as const;

export const PALETTES = {
  aurora: { label: msg("Aurora"), dark: ["#7ee8fa", "#80ff9a", "#b49bff"], light: ["#0a7ea4", "#2b8a3e", "#6d48c8"] },
  sunset: { label: msg("Sunset"), dark: ["#ffb199", "#ff6a88", "#ffd27a"], light: ["#c2410c", "#be185d", "#a16207"] },
  ocean: { label: msg("Ocean"), dark: ["#4facfe", "#00e0ff"], light: ["#1d4ed8", "#0e7490"] },
  orchid: { label: msg("Orchid"), dark: ["#c3a6ff", "#ff9ad5"], light: ["#6d28d9", "#be185d"] },
  ember: { label: msg("Ember"), dark: ["#ffc46b", "#ff5f6d"], light: ["#b45309", "#b91c1c"] },
  mono: { label: msg("Mono"), dark: ["#9aa4ae"], light: ["#5c6670"] },
} satisfies Record<WallpaperPalette, { label: string; light: string[]; dark: string[] }>;

export const FILLS = {
  midnight: { label: msg("Midnight"), dark: ["var(--ct-bg)", "#141b33"], light: ["var(--ct-bg)", "#e9eef8"] },
  dusk: { label: msg("Dusk"), dark: ["#1b1430", "var(--ct-bg)"], light: ["#f4effb", "var(--ct-bg)"] },
  deep_sea: { label: msg("Deep sea"), dark: ["#0a2230", "var(--ct-bg)"], light: ["#eaf5f8", "var(--ct-bg)"] },
  plum: { label: msg("Plum"), dark: ["#26132a", "var(--ct-bg)"], light: ["#fbeff4", "var(--ct-bg)"] },
  forest: { label: msg("Forest"), dark: ["#0f2218", "var(--ct-bg)"], light: ["#ecf6ef", "var(--ct-bg)"] },
} satisfies Record<WallpaperFillPreset, { label: string; light: [string, string]; dark: [string, string] }>;

const hexColor = /^#[0-9a-f]{6}$/i;

const blendFillStop = (color: string, strength: number) => strength === 1 ? color
  : `color-mix(in srgb, ${color} ${Number((strength * 100).toFixed(3))}%, var(--ct-bg))`;

export function wallpaperFill(fill: WallpaperFill | undefined, light: boolean, strength = 1): string {
  if (!fill || !hasOwn(FILLS, fill.preset)) return "none";
  const [first, second] = FILLS[fill.preset][light ? "light" : "dark"].map(color => blendFillStop(color, strength));
  return fill.mode === "gradient" ? `linear-gradient(160deg, ${first}, ${second})` : first;
}

export function wallpaperPalette(palette: WallpaperPalette | undefined, light: boolean): string {
  if (!palette || !hasOwn(PALETTES, palette)) {
    return "linear-gradient(90deg, #0d1117 50%, #c9d1d9 50%)";
  }
  return inkGradient(PALETTES[palette][light ? "light" : "dark"]);
}

export function wallpaperDefaultOpacity(pattern: ChatPattern, light: boolean, painted: boolean): number {
  if (pattern === "image") return 0.30;
  if (pattern === "dots") return DOT_OPACITY[light ? "light" : "dark"];
  if (pattern === "svg") return light ? 0.06 : 0.12;
  if (pattern === "grid" || pattern === "icon") return light ? 0.03 : 0.025;
  return painted ? (light ? 0.08 : 0.11) : DOODLE_OPACITY[light ? "light" : "dark"];
}

export function wallpaperDefaultScale(pattern: ChatPattern): number {
  return pattern === "dots" || pattern === "grid" || pattern === "icon" ? 20 : 360;
}

export function effectiveWallpaper(theme: Pick<ThemeConfig, "chat_background">, setting?: ChatWallpaper): ChatWallpaper {
  return setting ?? { background: theme.chat_background ?? { pattern: "none" } };
}

export function wallpaperSummary(theme: ThemeConfig, setting?: ChatWallpaper): string {
  const { background, palette, fill, asset_label } = effectiveWallpaper(theme, setting);
  if (background.pattern === "none" && !fill && !background.gradient) return t("None · plain background");
  if (background.pattern === "dots" && background.opacity === undefined && !palette && !fill) return t("Dots");
  const patternEntry = WALLPAPER_PATTERNS.find(value => value.id === background.pattern);
  const label = asset_label ?? (patternEntry ? t(patternEntry.label) : background.pattern);
  const style = palette && fill
    ? t("{palette} on {fill}", { palette: t(PALETTES[palette].label), fill: t(FILLS[fill.preset].label) })
    : palette ? t(PALETTES[palette].label) : fill ? t(FILLS[fill.preset].label) : "";
  const intensity = background.opacity ?? wallpaperDefaultOpacity(background.pattern, isLightColor(theme.background), Boolean(palette));
  return [label, style, `${Number((intensity * 100).toFixed(1))}%`].filter(Boolean).join(" · ");
}

export function wallpaperThumbnailIntensity(light: boolean): number {
  return light ? 1.6 : 1;
}

type WallpaperTheme = Pick<ThemeConfig, "chat_background" | "foreground">;

export function wallpaperRenderStyle(
  theme: WallpaperTheme,
  setting: ChatWallpaper | undefined,
  light: boolean,
  assetUrl?: string,
  intensityMultiplier = 1,
): Record<string, string> {
  if (setting?.asset && (!assetUrl || !assetUrl.startsWith("blob:"))) {
    return wallpaperRenderStyle(theme, undefined, light);
  }
  const wallpaper = effectiveWallpaper(theme, setting);
  const { background, palette, fill } = wallpaper;
  const { pattern } = background;
  const swatch = WALLPAPER_PATTERNS.find(candidate => candidate.id === pattern);
  const art = swatch && "art" in swatch ? swatch.art : undefined;

  if (!setting && (!art || pattern === "doodles") && !background.colors) {
    return backdrop(chatBackgroundToCSS(theme, light));
  }
  const strength = bounded(wallpaper.fill_strength, 0, 1, 1);
  const fillStyle = fill ? wallpaperFill(fill, light, strength) : gradientFill(theme, background, light, setting ? strength : undefined);
  if (pattern === "none") return backdrop(fillStyle);

  const painted = palette !== undefined || Boolean(background.colors?.length || background.color);
  const opacity = Math.min(1, intensityMultiplier * bounded(
    background.opacity, 0, pattern === "image" ? 0.30 : 0.24, wallpaperDefaultOpacity(pattern, light, painted),
  ));
  if (pattern === "image" && assetUrl) {
    const scrim = `color-mix(in srgb, var(--ct-bg) ${Math.round((1 - opacity) * 100)}%, transparent)`;
    return backdrop(`linear-gradient(${scrim}, ${scrim}), url("${assetUrl}") center / cover no-repeat`);
  }
  const scale = bounded(background.scale, 8, 512, wallpaperDefaultScale(pattern));
  let mask: string | undefined;
  if (pattern === "dots") {
    mask = dotsMask(scale);
  } else if (pattern === "grid") {
    const angle = bounded(background.rotation, -360, 360, 0);
    mask = [angle, angle + 90].map(direction => `repeating-linear-gradient(${direction}deg, #fff8 0 1px, transparent 1px ${scale}px)`).join(", ");
  } else {
    const tile = art ?? assetUrl ?? chatPatternTile(background, scale);
    if (tile) mask = `url("${tile}") 0 0 / ${scale}px ${scale}px repeat`;
  }
  const rotation = mask && (art || assetUrl) ? bounded(background.rotation, -360, 360, 0) : 0;
  return {
    ...backdrop(fillStyle, mask, inkGradient(inkStops(background, palette, light)), opacity),
    "--ct-wallpaper-rotation": `${rotation}deg`,
    "--ct-wallpaper-rotation-inset": rotation === 0 ? "0px" : "-55vmax",
  };
}

function gradientFill(theme: WallpaperTheme, background: ChatBackground, light: boolean, strength?: number): string {
  if (strength !== undefined && background.gradient) {
    const gradient = background.gradient;
    const stops = gradient.stops.map(color => blendFillStop(color, strength)).join(", ");
    return gradient.kind === "linear" ? `linear-gradient(${gradient.angle ?? 135}deg, ${stops})` : `radial-gradient(ellipse at center, ${stops})`;
  }
  return background.gradient
    ? chatBackgroundToCSS({ ...theme, chat_background: { pattern: "none", gradient: background.gradient } }, light)
    : "none";
}

function backdrop(fill: string, mask?: string, ink?: string, opacity?: number): Record<string, string> {
  return {
    "--ct-wallpaper-fill": fill,
    "--ct-wallpaper-mask": mask ?? "none",
    "--ct-wallpaper-ink": mask && ink ? ink : "none",
    "--ct-wallpaper-opacity": String(opacity ?? 0),
  };
}

function inkStops(background: ChatBackground, palette: WallpaperPalette | undefined, light: boolean): string[] {
  if (palette && hasOwn(PALETTES, palette)) return PALETTES[palette][light ? "light" : "dark"];
  const colors = background.colors;
  if (colors && colors.length >= 1 && colors.length <= 3 && colors.every(color => hexColor.test(color))) return colors;
  return [background.color && hexColor.test(background.color) ? background.color : "var(--ct-fg)"];
}

function dotsMask(scale: number): string {
  return `radial-gradient(circle, #fff 0.75px, transparent 1.1px) ${scale / 2}px ${scale / 2}px / ${scale}px ${scale}px repeat`;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function inkGradient(stops: string[]): string {
  return stops.length === 1 ? stops[0] : `linear-gradient(180deg, ${stops.join(", ")})`;
}

function bounded(value: number | undefined, min: number, max: number, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
