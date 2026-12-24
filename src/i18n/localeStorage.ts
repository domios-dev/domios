import { DEFAULT_LOCALE, normalizeLocale, type UiLocale } from "@codeterm/chat-core";
import type { AppConfig } from "../lib/types";
import { composerDraftPersistence } from "../lib/frontendUpdate/draftPersistence";

export const LOCALE_STORAGE_KEY = "codeterm-locale-v1";

export function readCachedLocale(storage?: Pick<Storage, "getItem"> | null): UiLocale {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return normalizeLocale(store?.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function writeCachedLocale(
  locale: UiLocale,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(LOCALE_STORAGE_KEY, normalizeLocale(locale));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function localeFromConfig(config: Pick<AppConfig, "ui"> | null | undefined): UiLocale {
  return normalizeLocale(config?.ui?.language);
}

/**
 * Persists the new UI locale to AppConfig and localStorage, flushes any unsent composer drafts
 * to IndexedDB, then reloads only the current window so the dictionary stays constant per load.
 */
export async function applyLocaleChange(
  nextLocale: UiLocale,
  persistConfig: () => Promise<void>,
  options?: {
    storage?: Pick<Storage, "setItem"> | null;
    flushDrafts?: () => Promise<void>;
    reload?: () => void;
  },
): Promise<void> {
  const normalized = normalizeLocale(nextLocale);
  await persistConfig();
  writeCachedLocale(normalized, options?.storage);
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
