export type UiLocale = "en" | "ru";
export type LocalePreference = "system" | UiLocale;

export const DEFAULT_LOCALE: UiLocale = "en";
export const DEFAULT_LOCALE_PREFERENCE: LocalePreference = "system";
export const LOCALE_PREFERENCES = ["system", "en", "ru"] as const;
export const LOCALE_LABELS: Record<UiLocale, string> = {
  en: "English",
  ru: "Русский",
};

export type TranslationParams = Record<string, string | number>;

export interface PluralForms {
  one: string;
  few?: string;
  many: string;
  other?: string;
}

export interface LocaleDictionary {
  strings: Record<string, string>;
  plurals: Record<string, PluralForms>;
}

const EMPTY_STRINGS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_PLURALS: Readonly<Record<string, PluralForms>> = Object.freeze({});
const CONTEXT_SEPARATOR = "@@";
const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g;

let activeLocale: UiLocale = DEFAULT_LOCALE;
let activeStrings: Readonly<Record<string, string>> = EMPTY_STRINGS;
let activePlurals: Readonly<Record<string, PluralForms>> = EMPTY_PLURALS;
let activePluralRules: Intl.PluralRules | null = null;

function hasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER_RE, (match, name: string) =>
    hasOwn(params, name) ? String(params[name]) : match,
  );
}

const RU_LOCALE_TAG_RE = /^ru(?:$|[-_])/i;

export function normalizeLocale(value: unknown): UiLocale {
  return value === "ru" ? "ru" : DEFAULT_LOCALE;
}

export function normalizeLocalePreference(value: unknown): LocalePreference {
  return value === "en" || value === "ru" || value === "system" ? value : DEFAULT_LOCALE_PREFERENCE;
}

/**
 * Maps a device's primary OS/browser language (`languages[0]`) to a supported UI locale.
 * Only `ru` and `ru-*` map to Russian; every other language or empty list maps to English.
 */
export function resolveSystemLocale(
  languages: readonly (string | null | undefined)[] | string | null | undefined,
): UiLocale {
  const primary = typeof languages === "string"
    ? languages
    : Array.isArray(languages)
      ? languages[0]
      : undefined;
  if (typeof primary !== "string") return DEFAULT_LOCALE;
  return RU_LOCALE_TAG_RE.test(primary.trim()) ? "ru" : DEFAULT_LOCALE;
}

/** Resolves a stored preference (`system` | `en` | `ru`) against the local device's language. */
export function resolveLocale(
  preference: LocalePreference,
  systemLanguages: readonly (string | null | undefined)[] | string | null | undefined,
): UiLocale {
  const normalized = normalizeLocalePreference(preference);
  if (normalized === "system") return resolveSystemLocale(systemLanguages);
  return normalized;
}

export function getLocale(): UiLocale {
  return activeLocale;
}

export function getLocaleDictionary(): LocaleDictionary | null {
  if (activeLocale === DEFAULT_LOCALE) return null;
  return {
    strings: activeStrings as Record<string, string>,
    plurals: activePlurals as Record<string, PluralForms>,
  };
}

export function setLocaleRuntime(locale: UiLocale, dictionary?: LocaleDictionary | null): void {
  activeLocale = normalizeLocale(locale);
  if (activeLocale === DEFAULT_LOCALE || !dictionary) {
    activeStrings = EMPTY_STRINGS;
    activePlurals = EMPTY_PLURALS;
    activePluralRules = null;
    return;
  }
  activeStrings = dictionary.strings ?? EMPTY_STRINGS;
  activePlurals = dictionary.plurals ?? EMPTY_PLURALS;
  activePluralRules = new Intl.PluralRules(activeLocale);
}

export function contextKey(key: string, ctx?: string): string {
  return ctx ? `${key}${CONTEXT_SEPARATOR}${ctx}` : key;
}

/**
 * Translate an English source literal.
 * Plain O(1) lookup against the page's constant dictionary; falls back to English when missing.
 */
export function t(key: string, params?: TranslationParams, ctx?: string): string {
  if (activeLocale === DEFAULT_LOCALE) return interpolate(key, params);
  const lookup = contextKey(key, ctx);
  const template = hasOwn(activeStrings, lookup) ? activeStrings[lookup] : key;
  return interpolate(template, params);
}

/**
 * Translate a counted phrase with locale plural rules (Intl.PluralRules).
 * English source forms serve as both the key (`other`, with optional `ctx`) and the fallback.
 */
export function tp(
  one: string,
  other: string,
  count: number,
  params?: TranslationParams,
  ctx?: string,
): string {
  const merged: TranslationParams = params ? { count, ...params } : { count };
  if (activeLocale === DEFAULT_LOCALE) {
    return interpolate(count === 1 ? one : other, merged);
  }
  const lookup = contextKey(other, ctx);
  if (!hasOwn(activePlurals, lookup)) {
    return interpolate(count === 1 ? one : other, merged);
  }
  const forms = activePlurals[lookup];
  const category = (activePluralRules ?? new Intl.PluralRules(activeLocale)).select(count);
  const template =
    (category === "one" ? forms.one
      : category === "few" ? forms.few
        : category === "many" ? forms.many
          : forms.other)
    ?? forms.many
    ?? forms.other
    ?? forms.one;
  return interpolate(template, merged);
}

/** Identity marker for static English strings stored in constants and translated via `t()` at render. */
export function msg<T extends string>(text: T): T {
  return text;
}

export function formatDateTime(
  value: Date | number,
  options?: Intl.DateTimeFormatOptions,
): string {
  return new Intl.DateTimeFormat(activeLocale, options).format(value);
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(activeLocale, options).format(value);
}
