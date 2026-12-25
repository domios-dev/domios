import { appShortcutBinding, type AppShortcutAction, type AppShortcutBindings } from "../appShortcuts";
import type { ComposerMention, MentionQuery } from "../composerMentions";
import { formatBindingCaps, isMac } from "../keybindings";
import { t } from "../../i18n";

export const DICTATION_ACTION = "action:dictation";
export const SCREENSHOT_ACTION = "action:screenshot";
export const SCREEN_RECORDING_ACTION = "action:screen_recording";

export interface ComposerActionOptions {
  /** False on web/phone browsers without getDisplayMedia so Screenshot is hidden. */
  screenshotAvailable?: boolean;
  /** True when the global screenshot hotkey could not be claimed (conflict/unsupported); leaves row right edge blank. */
  screenshotHotkeyInactive?: boolean;
  /** True only where the native recorder exists. */
  screenRecordingAvailable?: boolean;
  screenRecordingHotkeyInactive?: boolean;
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
  return caps.length > 0 ? { caps } : { prefix: t("Hold"), caps: ["Space"] };
}

function globalShortcutCaps(
  action: AppShortcutAction,
  bindings: AppShortcutBindings | undefined,
  mac: boolean,
  inactive: boolean | undefined,
): string[] {
  if (inactive) return [];
  return formatBindingCaps(appShortcutBinding(action, bindings ?? {}, mac), mac);
}

export function composerActions(query: string, options?: ComposerActionOptions): ComposerMention[] {
  const needle = query.toLowerCase();
  const mac = options?.mac ?? isMac;
  const rows: ComposerMention[] = [];
  const add = (
    row: Pick<ComposerMention, "id" | "icon" | "label" | "description" | "shortcutPrefix" | "shortcutCaps">,
  ) => {
    const label = row.label.toLowerCase();
    if (!label.startsWith(needle)) return;
    rows.push({
      ...row,
      kind: "action",
      insertText: "",
      group: "Actions",
      exact: needle === label,
      titlePrefix: true,
      match: 0,
    });
  };

  const shortcut = dictationShortcutDisplay(options?.bindings, mac);
  add({
    id: DICTATION_ACTION,
    icon: "mic",
    label: t("Dictation"),
    description: t("Speak into this draft"),
    shortcutPrefix: shortcut.prefix,
    shortcutCaps: shortcut.caps,
  });

  if (options?.screenshotAvailable !== false) {
    add({
      id: SCREENSHOT_ACTION,
      icon: "camera",
      label: t("Screenshot"),
      description: t("Capture screen or window"),
      shortcutCaps: globalShortcutCaps("screenshot", options?.bindings, mac, options?.screenshotHotkeyInactive),
    });
  }

  if (options?.screenRecordingAvailable) {
    add({
      id: SCREEN_RECORDING_ACTION,
      icon: "video",
      label: t("Screen recording"),
      description: t("Record an area or window"),
      shortcutCaps: globalShortcutCaps("screen_recording", options.bindings, mac, options.screenRecordingHotkeyInactive),
    });
  }

  return rows;
}
