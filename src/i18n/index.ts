import {
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  contextKey,
  formatDateTime,
  formatNumber,
  getLocale,
  getLocaleDictionary,
  msg,
  normalizeLocale,
  setLocaleRuntime,
  t,
  tp,
  type LocaleDictionary,
  type PluralForms,
  type TranslationParams,
  type UiLocale,
} from "@codeterm/chat-core";
import {
  LOCALE_STORAGE_KEY,
  applyLocaleChange,
  localeFromConfig,
  readCachedLocale,
  writeCachedLocale,
} from "./localeStorage";

export {
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  applyLocaleChange,
  contextKey,
  formatDateTime,
  formatNumber,
  getLocale,
  getLocaleDictionary,
  localeFromConfig,
  msg,
  normalizeLocale,
  readCachedLocale,
  setLocaleRuntime,
  t,
  tp,
  writeCachedLocale,
};
export type { LocaleDictionary, PluralForms, TranslationParams, UiLocale };

export type LocaleLoader = (locale: UiLocale) => Promise<LocaleDictionary | null>;

const defaultLocaleLoader: LocaleLoader = async (locale) => {
  if (locale === "ru") {
    const mod = await import("./locales/ru.json", { with: { type: "json" } });
    return mod.default as LocaleDictionary;
  }
  return null;
};

/**
 * Loads the chosen locale once before the UI mounts.
 * English users never fetch the Russian chunk. Any load error falls back to English.
 */
export async function initI18n(
  locale?: UiLocale,
  loader: LocaleLoader = defaultLocaleLoader,
): Promise<UiLocale> {
  const target = normalizeLocale(locale ?? readCachedLocale());
  if (target === DEFAULT_LOCALE) {
    setLocaleRuntime(DEFAULT_LOCALE, null);
    if (typeof document !== "undefined") document.documentElement.lang = DEFAULT_LOCALE;
    return DEFAULT_LOCALE;
  }
  try {
    const dict = await loader(target);
    if (dict) {
      setLocaleRuntime(target, dict);
      if (typeof document !== "undefined") document.documentElement.lang = target;
      return target;
    }
  } catch {
    // Fall back to English so a missing or unreadable locale chunk never blanks the UI.
  }
  setLocaleRuntime(DEFAULT_LOCALE, null);
  if (typeof document !== "undefined") document.documentElement.lang = DEFAULT_LOCALE;
  return DEFAULT_LOCALE;
}
