import {
  normalizeLocalePreference,
  type LocalePreference,
} from "@codeterm/chat-core";
import type { AppConfig } from "../lib/types";
import { composerDraftPersistence } from "../lib/frontendUpdate/draftPersistence";

export const LOCALE_STORAGE_KEY = "codeterm-locale-v1";
export const URL_LOCALE_PARAM = "lang";

/**
 * Non-persistent URL override (`?lang=en` | `?lang=ru` | `?lang=system`) for QA scripts,
 * browser automation, and agents that locate controls by English labels.
 */
export function readUrlLocaleOverride(search?: string | null): LocalePreference | null {
  try {
    const rawSearch = search ?? (typeof window !== "undefined" ? window.location.search : "");
    if (!rawSearch) return null;
    const raw = new URLSearchParams(rawSearch).get(URL_LOCALE_PARAM)?.trim().toLowerCase();
    if (raw === "en" || raw === "ru" || raw === "system") return raw;
    return null;
  } catch {
    return null;
  }
}

export function readRawCachedLocale(storage?: Pick<Storage, "getItem"> | null): string | null {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return store?.getItem(LOCALE_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function readCachedLocale(storage?: Pick<Storage, "getItem"> | null): LocalePreference {
  return normalizeLocalePreference(readRawCachedLocale(storage));
}

/** Stores only the user's choice (`system` | `en` | `ru`), never the resolved language. */
export function writeCachedLocale(
  preference: LocalePreference,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(LOCALE_STORAGE_KEY, normalizeLocalePreference(preference));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function localeFromConfig(config: Pick<AppConfig, "ui"> | null | undefined): LocalePreference {
  return normalizeLocalePreference(config?.ui?.language);
}

let reloadTriggered = false;

export function isLocaleReloadTriggered(): boolean {
  return reloadTriggered;
}

export function markLocaleReloadTriggered(): void {
  reloadTriggered = true;
}

export function resetLocaleReloadGuardForTest(): void {
  reloadTriggered = false;
}

/** Flushes unsent composer drafts to IndexedDB and reloads the current window once. */
export async function flushDraftsAndReload(options?: {
  flushDrafts?: () => Promise<void>;
  reload?: () => void;
}): Promise<void> {
  try {
    await (options?.flushDrafts ? options.flushDrafts() : composerDraftPersistence.flush());
  } catch {
    // Do not block the language switch if draft storage is unavailable.
  }
  const reload = options?.reload ?? (() => {
    if (typeof window !== "undefined") window.location.reload();
  });
  reload();
}

/**
 * Persists the new UI locale preference to AppConfig and localStorage, flushes any unsent composer
 * drafts to IndexedDB, then reloads only the current window so the dictionary stays constant per load.
 */
export async function applyLocaleChange(
  nextPreference: LocalePreference,
  persistConfig: () => Promise<void>,
  options?: {
    storage?: Pick<Storage, "setItem"> | null;
    flushDrafts?: () => Promise<void>;
    reload?: () => void;
  },
): Promise<void> {
  const normalized = normalizeLocalePreference(nextPreference);
  await persistConfig();
  writeCachedLocale(normalized, options?.storage);
  if (!options?.reload) markLocaleReloadTriggered();
  await flushDraftsAndReload(options);
}
