import { Window } from "happy-dom";
import {
  cacheThemeSnapshot,
  DEFAULT_BORDER_STRENGTH,
  DEFAULT_THEME,
  isLightColor,
  readCachedTheme,
  readCachedThemeVars,
  themeToCSS,
} from "./themeCss";
import type { ThemeConfig } from "./types";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { blendColor, parseHex } from "./colors";

let passed = 0;
let failed = 0;

function assert(label: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

function setupDom() {
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: window.localStorage, configurable: true });
}

function luminance(hex: string): number {
  return parseHex(hex).map(channel => {
    const value = channel / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
}

function contrastRatio(a: string, b: string): number {
  return (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
}

setupDom();

const lightTheme: ThemeConfig = {
  ...DEFAULT_THEME,
  name: "github-light",
  background: "#f6f8fa",
  foreground: "#1f2328",
  blue: "#0969da",
  bright_black: "#57606a",
};

console.log("themeCss tests");

for (const theme of [lightTheme, DEFAULT_THEME]) {
  assert(`${theme.name}: the chat has no backdrop by default`, themeToCSS(theme)["--ct-chat-backdrop"] === "none");
}

for (const theme of [lightTheme, DEFAULT_THEME]) {
  const edgeTokens = ["--ct-border", "--ct-border-default", "--ct-panel-edge", "--ct-decorative-edge", "--ct-input-border", "--ct-tray-divider"];
  const lowStrength = themeToCSS(theme, 0);
  const highStrength = themeToCSS(theme, 1);
  assert(`${theme.name}: border strength changes neutral edges`, edgeTokens.every(token => lowStrength[token] !== highStrength[token]));
  for (const vars of [lowStrength, themeToCSS(theme), highStrength]) {
    assert(`${theme.name}: border strength preserves semantic colors`, vars["--ct-accent"] === theme.blue && vars["--ct-err"] === theme.red);
  }
  assert(`${theme.name}: an unset strength uses 25% on the slider`, DEFAULT_BORDER_STRENGTH === 0.25);
  assert(`${theme.name}: intermediate values produce intermediate outlines`,
    themeToCSS(theme, 0.125)["--ct-panel-edge"] !== themeToCSS(theme, 0.625)["--ct-panel-edge"]);
}

{
  const theme = {
    ...lightTheme,
    chat_background: {
      pattern: "icon",
      icon: "cat",
      scale: 48,
      rotation: -12,
      color: "#5359a8",
      opacity: 1,
      gradient: { kind: "linear", angle: 35, stops: ["#5359a8", "#419a80"] },
    },
  } satisfies ThemeConfig;
  const backdrop = themeToCSS(theme)["--ct-chat-backdrop"];
  assert("custom background remains enabled when selected", backdrop !== "none");

  const none = themeToCSS({ ...theme, chat_background: { pattern: "none" } });
  assert("none clears the previous background", none["--ct-chat-backdrop"] === "none");
  const radial = themeToCSS({ ...theme, chat_background: {
    pattern: "none",
    gradient: { ...theme.chat_background.gradient, kind: "radial" },
  } });
  assert("gradient alone remains enabled", radial["--ct-chat-backdrop"] !== "none");

  const grid = themeToCSS({ ...theme, chat_background: { pattern: "grid", scale: 32, rotation: 20 } });
  assert("grid background remains enabled when selected", grid["--ct-chat-backdrop"] !== "none");
}

for (const theme of [lightTheme, DEFAULT_THEME]) {
  const painted: ThemeConfig = { ...theme, chat_background: { pattern: "doodles" } };
  const vars = themeToCSS(painted);
  cacheThemeSnapshot(painted, vars);
  assert("first-paint cache excludes the doodle SVG and preserves theme colors",
    readCachedTheme()?.chat_background === undefined
      && readCachedThemeVars()?.["--ct-chat-backdrop"] === undefined
      && readCachedThemeVars()?.["--ct-bg"] === theme.background);
}

{
  const vars = themeToCSS(lightTheme);
  assert("themeToCSS uses theme background", vars["--ct-bg"] === lightTheme.background);
  assert("themeToCSS uses theme foreground", vars["--ct-fg"] === lightTheme.foreground);
  assert("themeToCSS derives elevated background", vars["--ct-bg-elev"] !== vars["--ct-bg"]);
  assert("accent text stays readable", contrastRatio(lightTheme.blue, vars["--ct-on-accent"]) >= 4.5);
}

{
  const vars = themeToCSS(DEFAULT_THEME);
  assert("accent text stays readable", contrastRatio(DEFAULT_THEME.blue, vars["--ct-on-accent"]) >= 4.5);
  const mention = vars["--ct-mention-text"] === "var(--ct-accent)" ? DEFAULT_THEME.blue : vars["--ct-mention-text"];
  const mentionSurface = blendColor(vars["--ct-surface"], DEFAULT_THEME.blue, .08);
  assert("dark mentions expose accessible text", contrastRatio(mention, blendColor(mentionSurface, DEFAULT_THEME.blue, .12)) >= 4.5);
}

{
  const theme = { ...lightTheme, blue: "#58a6ff" };
  const vars = themeToCSS(theme);
  const mention = vars["--ct-mention-text"] === "var(--ct-accent)" ? theme.blue : vars["--ct-mention-text"];
  const mentionSurface = blendColor(vars["--ct-surface"], theme.blue, .08);
  assert("low contrast light mentions retain readable text", contrastRatio(mention, blendColor(mentionSurface, theme.blue, .12)) >= 4.5);
}

{
  cacheThemeSnapshot(lightTheme);
  const cached = readCachedTheme();
  const vars = readCachedThemeVars();
  assert("cached theme restores before backend config", cached?.name === "github-light");
  assert("cached vars restore before React render", vars?.["--ct-bg"] === lightTheme.background);
}

{
  const html = readFileSync("index.html", "utf8");
  const bootstrap = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  for (const background of [lightTheme.background, DEFAULT_THEME.background, "#50ce50", "#c080c0"]) {
    setupDom();
    cacheThemeSnapshot({ ...lightTheme, background });
    runInNewContext(bootstrap, { document: window.document, localStorage: window.localStorage });
    const root = window.document.documentElement;
    const expected = isLightColor(background) ? "light" : "dark";
    assert(`first paint restores the app theme mode for ${background}`, root.dataset.ctTheme === expected && root.style.colorScheme === expected);
    assert(`first paint restores the background variable for ${background}`, root.style.getPropertyValue("--ct-bg") === background);
  }
}

for (const name of ["github-dark", "github-light", "dracula"]) {
  const values = Object.fromEntries([...readFileSync(`src-tauri/themes/${name}.toml`, "utf8").matchAll(/^(\w+) = "([^"]+)"/gm)].map(match => [match[1], match[2]])) as unknown as ThemeConfig;
  const vars = themeToCSS(values);
  const own = blendColor(vars["--ct-surface"], values.blue, .08);
  const relayed = blendColor(values.background, values.foreground, .04);
  const text = vars["--ct-mention-text"] === "var(--ct-accent)" ? values.blue : vars["--ct-mention-text"];
  for (const bubble of [own, relayed]) {
    assert(`${name}: bubble foreground contrast >= 7`, contrastRatio(values.foreground, bubble) >= 7);
    assert(`${name}: mention contrast >= 4.5`, contrastRatio(text, blendColor(bubble, values.blue, .12)) >= 4.5);
    assert(`${name}: hovered mention contrast >= 4.5`, contrastRatio(text, blendColor(bubble, values.blue, .18)) >= 4.5);
    assert(`${name}: muted mention contrast >= 4.5`, contrastRatio(blendColor(vars["--ct-surface"], values.foreground, .75), bubble) >= 4.5);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) throw new Error(`${failed} test(s) failed`);
