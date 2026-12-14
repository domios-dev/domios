/** Why the daemon would not start a tab on any of a harness's accounts. */
export type AccountRefusalCode = "provider_signed_out" | "provider_at_limit" | "provider_account_removing";

export interface AccountRefusal {
  code: AccountRefusalCode;
  provider: string;
  providerName: string;
  accountId: string;
  resetsAtMs: number | null;
}

const CODES: ReadonlySet<string> = new Set<AccountRefusalCode>(["provider_signed_out", "provider_at_limit", "provider_account_removing"]);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : null;

const text = (value: unknown): string => typeof value === "string" ? value : "";

function parseJson(source: string): unknown {
  const start = source.indexOf("{");
  if (start < 0) return null;
  try { return JSON.parse(source.slice(start, source.lastIndexOf("}") + 1)); } catch { return null; }
}

/** Reads the typed refusal from a response body, a transport error, or the text either was flattened to. */
export function parseAccountRefusal(input: unknown): AccountRefusal | null {
  if (typeof input === "string") {
    const parsed = parseJson(input);
    return parsed === null ? null : parseAccountRefusal(parsed);
  }
  const object = record(input);
  if (!object) return null;
  if (CODES.has(text(object.code))) {
    const provider = text(object.provider);
    return {
      code: object.code as AccountRefusalCode,
      provider,
      providerName: text(object.provider_name) || provider || "This harness",
      accountId: text(object.account_id),
      resetsAtMs: typeof object.resets_at_ms === "number" ? object.resets_at_ms : null,
    };
  }
  for (const nested of [object.error, object.body, object.message, object.cause]) {
    const found = nested === undefined ? null : parseAccountRefusal(nested);
    if (found) return found;
  }
  return null;
}

/** The refusal as text a string-only notice can carry; `describeError` reads it back. */
export function accountRefusalDetail(input: unknown): string | null {
  const refusal = parseAccountRefusal(input);
  return refusal && JSON.stringify({ error: {
    code: refusal.code,
    provider: refusal.provider,
    provider_name: refusal.providerName,
    account_id: refusal.accountId,
    ...(refusal.resetsAtMs === null ? {} : { resets_at_ms: refusal.resetsAtMs }),
  } });
}
