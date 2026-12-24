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
  flushDraftsAndReload,
  isLocaleReloadTriggered,
  localeFromConfig,
  markLocaleReloadTriggered,
  readCachedLocale,
  readRawCachedLocale,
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

export interface TimeoutClock {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export const SYSTEM_LOCALE_TIMEOUT_MS = 500;
export const LOCALE_DICT_TIMEOUT_MS = 3_000;

export interface InitI18nOptions {
  loader?: LocaleLoader;
  storage?: Pick<Storage, "getItem"> | null;
  search?: string | null;
  detectSystemLanguages?: SystemLanguagesDetector;
  systemLocaleTimeoutMs?: number;
  dictTimeoutMs?: number;
  clock?: TimeoutClock;
}

export interface SyncLocaleFromConfigOptions {
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  search?: string | null;
  currentLocale?: UiLocale;
  detectSystemLanguages?: SystemLanguagesDetector;
  systemLocaleTimeoutMs?: number;
  clock?: TimeoutClock;
  flushDrafts?: () => Promise<void>;
  reload?: () => void;
}

const DEFAULT_CLOCK: TimeoutClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

let currentInitEpoch = 0;
let detectedSystemLanguages: readonly string[] | null = null;
let attemptedLocale: UiLocale | null = null;

export function resetI18nStartupStateForTest(): void {
  detectedSystemLanguages = null;
  attemptedLocale = null;
}

function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  fallback: T,
  clock: TimeoutClock = DEFAULT_CLOCK,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return work.catch(() => fallback);
  }
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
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
  const epoch = ++currentInitEpoch;
  const isOptionsArg = typeof preferenceOrOptions === "object" && preferenceOrOptions !== null;
  const options: InitI18nOptions = isOptionsArg
    ? preferenceOrOptions
    : typeof loaderOrOptions === "object" && loaderOrOptions !== null
      ? loaderOrOptions
      : {};
  const loader = typeof loaderOrOptions === "function"
    ? loaderOrOptions
    : options.loader ?? defaultLocaleLoader;
  const clock = options.clock ?? DEFAULT_CLOCK;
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
      clock,
    );
    if (epoch !== currentInitEpoch) return getLocale();
    if (!options.detectSystemLanguages) detectedSystemLanguages = systemLanguages;
    target = resolveLocale("system", systemLanguages);
  } else {
    target = effectivePreference;
  }

  if (target === DEFAULT_LOCALE) {
    attemptedLocale = DEFAULT_LOCALE;
    setLocaleRuntime(DEFAULT_LOCALE, null);
    if (typeof document !== "undefined") document.documentElement.lang = DEFAULT_LOCALE;
    return DEFAULT_LOCALE;
  }
  attemptedLocale = target;
  const dictTimeoutMs = options.dictTimeoutMs ?? LOCALE_DICT_TIMEOUT_MS;
  const dict = await raceWithTimeout(
    Promise.resolve().then(() => loader(target)),
    dictTimeoutMs,
    null,
    clock,
  );
  if (epoch !== currentInitEpoch) return getLocale();
  if (dict) {
    setLocaleRuntime(target, dict);
    if (typeof document !== "undefined") document.documentElement.lang = target;
    return target;
  }
  setLocaleRuntime(DEFAULT_LOCALE, null);
  if (typeof document !== "undefined") document.documentElement.lang = DEFAULT_LOCALE;
  return DEFAULT_LOCALE;
}

/**
 * Syncs an authenticated AppConfig language preference to the local cache and, if the resolved
 * language for this device differs from the running page's language, flushes unsent drafts and
 * reloads once. Skips reload when `?lang=` is set or localStorage cannot persist the value.
 */
export async function syncLocaleFromConfig(
  nextPreference: LocalePreference,
  options?: SyncLocaleFromConfigOptions,
): Promise<boolean> {
  const preference = normalizeLocalePreference(nextPreference);
  writeCachedLocale(preference, options?.storage);

  if (readUrlLocaleOverride(options?.search) !== null) return false;

  let target: UiLocale;
  if (preference === "system") {
    const systemLanguages = options?.detectSystemLanguages
      ? await raceWithTimeout(
          Promise.resolve().then(() => options.detectSystemLanguages!()),
          options.systemLocaleTimeoutMs ?? SYSTEM_LOCALE_TIMEOUT_MS,
          [],
          options.clock ?? DEFAULT_CLOCK,
        )
      : detectedSystemLanguages ?? await raceWithTimeout(
          Promise.resolve().then(() => detectSystemLanguages()),
          options?.systemLocaleTimeoutMs ?? SYSTEM_LOCALE_TIMEOUT_MS,
          [],
          options?.clock ?? DEFAULT_CLOCK,
        );
    if (!options?.detectSystemLanguages) detectedSystemLanguages = systemLanguages;
    target = resolveLocale("system", systemLanguages);
  } else {
    target = preference;
  }

  // Compare against the locale this load attempted to start (not getLocale()), so a failed/timed-out
  // dictionary load falls back to English without triggering an endless reload loop when config arrives.
  const baseline = options?.currentLocale ?? attemptedLocale ?? getLocale();
  if (target === baseline) return false;

  // Guard against reload loops when localStorage is blocked or read-only.
  if (readRawCachedLocale(options?.storage) !== preference) return false;

  if (isLocaleReloadTriggered()) return false;
  markLocaleReloadTriggered();

  await flushDraftsAndReload({ flushDrafts: options?.flushDrafts, reload: options?.reload });
  return true;
}
