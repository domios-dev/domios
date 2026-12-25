import { msg, t } from "./i18n";
export const SYSTEM_ORIGIN_LABEL = msg("System");

export function systemOriginLabel(context?: string): string {
  const label = context?.trim();
  const translated = t(SYSTEM_ORIGIN_LABEL);
  // i18n-ignore: compare against neutral origin key
  if (!label || label.toLowerCase() === SYSTEM_ORIGIN_LABEL.toLowerCase() || label.toLowerCase() === translated.toLowerCase()) {
    return translated;
  }
  return `${translated} · ${label}`;
}
