import { msg } from "../../i18n";
import type { SurfaceChromeSpec } from "./surfaceChromeModel";

export const BROWSER_SURFACE_TITLE = msg("Browser");

export const BROWSER_SURFACE_CHROME: SurfaceChromeSpec = {
  toolbar: [
    { id: "back", kind: "button", icon: "chevron-left", label: msg("Back"), when: "interactive", invoke: { method: "nav", args: { action: "back" } } },
    { id: "forward", kind: "button", icon: "chevron-right", label: msg("Forward"), when: "interactive", invoke: { method: "nav", args: { action: "forward" } } },
    { id: "reload", kind: "button", icon: "rotate-cw", label: msg("Reload"), when: "interactive", invoke: { method: "nav", args: { action: "reload" } } },
    { id: "address", kind: "input", label: msg("Address"), placeholder: msg("Address"), source: "url", when: "interactive", invoke: { method: "nav", args: { action: "goto" }, valueArg: "target" } },
    { id: "profile", kind: "select", label: msg("Browser profile"), source: "profiles", invoke: { method: "profiles.use", valueArg: "name" } },
  ],
  takeControl: true,
  pointAndAsk: true,
  snip: true,
  openExternal: true,
  clipboard: true,
};
