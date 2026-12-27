import { getLocale, t, tp } from "../../i18n";

export function memoryStatsSummary(memories: number, connections: number, indexed: number): string {
  const locale = getLocale() === "en" ? "en-US" : getLocale();
  const memPart = tp("{formatted} memory", "{formatted} memories", memories, { formatted: memories.toLocaleString(locale) });
  const connPart = tp("{formatted} connection", "{formatted} connections", connections, { formatted: connections.toLocaleString(locale) });
  const idxPart = t("{formatted} indexed", { formatted: indexed.toLocaleString(locale) });
  return `${memPart} · ${connPart} · ${idxPart}`;
}
