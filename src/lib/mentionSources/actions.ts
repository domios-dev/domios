import { appShortcutBinding, type AppShortcutBindings } from "../appShortcuts";
import type { ComposerMention, MentionQuery } from "../composerMentions";
import { formatBindingCaps, isMac } from "../keybindings";

export const DICTATION_ACTION = "action:dictation";
export const SCREENSHOT_ACTION = "action:screenshot";

export interface ComposerActionOptions {
  /** False on web/phone browsers without getDisplayMedia so Screenshot is hidden. */
  screenshotAvailable?: boolean;
  /** True when the global screenshot hotkey could not be claimed (conflict/unsupported); leaves row right edge blank. */
  screenshotHotkeyInactive?: boolean;
  /** Current user keybindings (used to show the live shortcut caps). */
  bindings?: AppShortcutBindings;
  /** Explicit platform override for tests; defaults to `isMac`. */
  mac?: boolean;
}

const ACTION_QUERY_RE = /@((?:dict|scr)[a-z]*)$/i;

export function composerActionQuery(
  input: string,
  start: number,
  end: number,
  options?: ComposerActionOptions,
): MentionQuery | null {
  if (start !== end) return null;
  const match = ACTION_QUERY_RE.exec(input.slice(0, start));
  if (!match || !composerActions(match[1], options).length) return null;
  return { start: match.index, end: start, partial: match[1] };
}

function dictationShortcutDisplay(bindings: AppShortcutBindings | undefined, mac: boolean): { prefix?: string; caps: string[] } {
  const binding = appShortcutBinding("dictation", bindings ?? {}, mac);
  const caps = formatBindingCaps(binding, mac);
  // Hold-Space push-to-talk still works in an empty composer even if the user clears the chord.
  return caps.length > 0 ? { caps } : { prefix: "Hold", caps: ["Space"] };
}

function screenshotShortcutCaps(
  bindings: AppShortcutBindings | undefined,
  mac: boolean,
  inactive: boolean | undefined,
): string[] {
  if (inactive) return [];
  const binding = appShortcutBinding("screenshot", bindings ?? {}, mac);
  return formatBindingCaps(binding, mac);
}

export function composerActions(query: string, options?: ComposerActionOptions): ComposerMention[] {
  const needle = query.toLowerCase();
  const mac = options?.mac ?? isMac;
  const rows: ComposerMention[] = [];

  const dictationLabel = "Dictation";
  if (dictationLabel.toLowerCase().startsWith(needle)) {
    const shortcut = dictationShortcutDisplay(options?.bindings, mac);
    rows.push({
      id: DICTATION_ACTION,
      kind: "action",
      icon: "mic",
      label: dictationLabel,
      description: "Speak into this draft",
      shortcutPrefix: shortcut.prefix,
      shortcutCaps: shortcut.caps,
      insertText: "",
      group: "Actions",
      exact: needle === dictationLabel.toLowerCase(),
      titlePrefix: true,
      match: 0,
    });
  }

  if (options?.screenshotAvailable !== false) {
    const screenshotLabel = "Screenshot";
    if (screenshotLabel.toLowerCase().startsWith(needle)) {
      rows.push({
        id: SCREENSHOT_ACTION,
        kind: "action",
        icon: "camera",
        label: screenshotLabel,
        description: "Capture screen or window",
        shortcutCaps: screenshotShortcutCaps(options?.bindings, mac, options?.screenshotHotkeyInactive),
        insertText: "",
        group: "Actions",
        exact: needle === screenshotLabel.toLowerCase(),
        titlePrefix: true,
        match: 0,
      });
    }
  }

  return rows;
}
