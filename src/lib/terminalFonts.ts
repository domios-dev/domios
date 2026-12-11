export const DEFAULT_TERMINAL_FONT = "JetBrains Mono, Cascadia Code, Fira Code, Consolas, monospace";

const TERMINAL_FONTS = [
  "Cascadia Code", "Cascadia Mono", "Consolas", "Courier New", "DejaVu Sans Mono",
  "Fira Code", "IBM Plex Mono", "Inconsolata", "Iosevka", "JetBrains Mono",
  "Liberation Mono", "Menlo", "Monaco", "SF Mono", "Source Code Pro", "Ubuntu Mono",
];
const FALLBACKS = ["serif", "sans-serif", "monospace"];
const SAMPLE = "MmWw0123{}[]@!=il|";

/** Find common terminal fonts the renderer can use without asking for access to system font files. */
export function availableTerminalFonts(): string[] {
  if (typeof document === "undefined") return [];
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return [];
  const measure = (family: string) => {
    context.font = `32px ${family}`;
    return context.measureText(SAMPLE).width;
  };
  const fallbackWidths = FALLBACKS.map(measure);
  return TERMINAL_FONTS.filter(family => FALLBACKS.some((fallback, index) =>
    measure(`"${family}", ${fallback}`) !== fallbackWidths[index]));
}
