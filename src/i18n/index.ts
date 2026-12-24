import {
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  LOCALE_LABELS,
  LOCALE_PREFERENCES,
  contextKey,
  formatDateTime,
  formatNumber,
  getLocale,
  getLocaleDictionary,
  msg,
  normalizeLocale,
  normalizeLocalePreference,
  resolveLocale,
  resolveSystemLocale,
  setLocaleRuntime,
  t,
  tp,
  type LocaleDictionary,
  type LocalePreference,
  type PluralForms,
  type TranslationParams,
  type UiLocale,
} from "@codeterm/chat-core";
import {
  LOCALE_STORAGE_KEY,
  URL_LOCALE_PARAM,
  applyLocaleChange,
  localeFromConfig,
  readCachedLocale,
  readUrlLocaleOverride,
  writeCachedLocale,
} from "./localeStorage";

export {
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  LOCALE_LABELS,
  LOCALE_PREFERENCES,
  LOCALE_STORAGE_KEY,
  URL_LOCALE_PARAM,
  applyLocaleChange,
  contextKey,
  formatDateTime,
  formatNumber,
  getLocale,
  getLocaleDictionary,
  localeFromConfig,
  msg,
  normalizeLocale,
  normalizeLocalePreference,
  readCachedLocale,
  readUrlLocaleOverride,
  resolveLocale,
  resolveSystemLocale,
  setLocaleRuntime,
  t,
  tp,
  writeCachedLocale,
};
export type { LocaleDictionary, LocalePreference, PluralForms, TranslationParams, UiLocale };

export type LocaleLoader = (locale: UiLocale) => Promise<LocaleDictionary | null>;
export type SystemLanguagesDetector = () => Promise<readonly string[]> | readonly string[];

export const SYSTEM_LOCALE_TIMEOUT_MS = 500;

export interface InitI18nOptions {
  loader?: LocaleLoader;
  storage?: Pick<Storage, "getItem"> | null;
  search?: string | null;
  detectSystemLanguages?: SystemLanguagesDetector;
  systemLocaleTimeoutMs?: number;
}

function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return work.catch(() => fallback);
  }
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

const defaultLocaleLoader: LocaleLoader = async (locale) => {
  if (locale === "ru") {
    const mod = await import("./locales/ru.json", { with: { type: "json" } });
    return mod.default as LocaleDictionary;
  }
  return null;
};

/** Reads the browser's primary language (`navigator.languages[0]`, falling back to `navigator.language`). */
export function readBrowserSystemLanguages(
  nav: Pick<Navigator, "languages" | "language"> | null | undefined = typeof navigator !== "undefined" ? navigator : null,
): readonly string[] {
  if (!nav) return [];
  if (Array.isArray(nav.languages) && nav.languages.length > 0) {
    return [nav.languages[0]];
  }
  if (typeof nav.language === "string" && nav.language.trim()) {
    return [nav.language];
  }
  return [];
}

/**
 * Reads the device's OS locale on desktop Tauri (avoiding WKWebView bundle-localization clamps
 * on macOS and WebView2/WebKitGTK divergence) and falls back to `navigator.languages[0]` on web.
 */
export async function detectSystemLanguages(): Promise<readonly string[]> {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const nativeLocale = await invoke<string | null>("get_system_locale");
      if (typeof nativeLocale === "string" && nativeLocale.trim()) {
        return [nativeLocale.trim()];
      }
    } catch {
      // Fall back to browser language reporting if the native command is unavailable.
    }
  }
  return readBrowserSystemLanguages();
}

/**
 * Resolves and loads the active UI locale once before the UI mounts (no flash of English).
 * Precedence: explicit argument > `?lang=` URL parameter > stored preference (`system` default).
 * English users never fetch the Russian chunk. Any load error falls back to English.
 */
export async function initI18n(
  preferenceOrOptions?: LocalePreference | InitI18nOptions,
  loaderOrOptions?: LocaleLoader | InitI18nOptions,
): Promise<UiLocale> {
  const isOptionsArg = typeof preferenceOrOptions === "object" && preferenceOrOptions !== null;
  const options: InitI18nOptions = isOptionsArg
    ? preferenceOrOptions
    : typeof loaderOrOptions === "object" && loaderOrOptions !== null
      ? loaderOrOptions
      : {};
  const loader = typeof loaderOrOptions === "function"
    ? loaderOrOptions
    : options.loader ?? defaultLocaleLoader;
  const explicitPreference = typeof preferenceOrOptions === "string"
    ? normalizeLocalePreference(preferenceOrOptions)
    : null;
  const effectivePreference = explicitPreference
    ?? readUrlLocaleOverride(options.search)
    ?? readCachedLocale(options.storage);

  let target: UiLocale;
  if (effectivePreference === "system") {
    const detector = options.detectSystemLanguages ?? detectSystemLanguages;
    const timeoutMs = options.systemLocaleTimeoutMs ?? SYSTEM_LOCALE_TIMEOUT_MS;
    const systemLanguages = await raceWithTimeout(
      Promise.resolve().then(() => detector()),
      timeoutMs,
      [],
    );
    target = resolveLocale("system", systemLanguages);
  } else {
    target = effectivePreference;
  }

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
