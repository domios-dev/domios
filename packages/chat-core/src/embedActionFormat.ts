export const EMBED_ACTION_MAX_MESSAGE_CHARS = 4000;

export interface EmbedActionFormatInput {
  app: string;
  appTitle: string;
  view: string;
  action: string;
  payload?: unknown;
}

export interface ParsedEmbedActionMeta {
  app: string;
  view: string;
  action: string;
  payload: unknown;
  payloadJson: string | null;
}

export interface ParsedEmbedActionMessage {
  visibleText: string;
  meta: ParsedEmbedActionMeta;
}

function sanitizeAttrToken(raw: string): string {
  return raw.replace(/[\r\n"\]\\]/g, "").trim();
}

function extractHumanLabel(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  for (const key of ["label", "summary", "text"]) {
    const val = obj[key];
    if (typeof val === "string") {
      const cleaned = val.replace(/\s+/g, " ").trim();
      if (cleaned) return cleaned.slice(0, 160);
    }
  }
  return null;
}

function stripRedundantLabelFromPayload(payload: unknown, usedLabel: boolean): unknown {
  if (!usedLabel || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const obj = payload as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "label") continue;
    rest[key] = value;
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Formats an interactive embed action as a tracked owner message:
 * human-readable first line (rendered visibly in the owner bubble) followed by a
 * structured `[domios:embed-action ...]` footer rendered as a collapsed chip in chat
 * while still readable by the posting agent.
 */
export function formatEmbedActionMessage(input: EmbedActionFormatInput): string | null {
  const action = sanitizeAttrToken(input.action);
  if (!action) return null;
  const app = sanitizeAttrToken(input.app);
  const view = sanitizeAttrToken(input.view);
  if (!app || !view) return null;

  const explicitLabel = extractHumanLabel(input.payload);
  const visible = explicitLabel ?? `${input.appTitle.trim() || app} · ${view}: ${action}`;
  const structuredPayload = stripRedundantLabelFromPayload(input.payload, explicitLabel !== null);

  const header = `[domios:embed-action app="${app}" view="${view}" action="${action}"]`;
  let payloadLine = "";
  if (structuredPayload !== undefined) {
    try {
      const encoded = JSON.stringify(structuredPayload);
      if (encoded && encoded !== "undefined") payloadLine = `\n${encoded}`;
    } catch {
      payloadLine = "";
    }
  }
  const full = `${visible}\n\n${header}${payloadLine}`;
  if (full.length <= EMBED_ACTION_MAX_MESSAGE_CHARS) return full;
  // Preserve the human label + header even if payload is huge.
  const maxPayload = Math.max(0, EMBED_ACTION_MAX_MESSAGE_CHARS - visible.length - header.length - 5);
  if (maxPayload <= 8 || !payloadLine) return `${visible}\n\n${header}`;
  return `${visible}\n\n${header}\n${payloadLine.slice(1, 1 + maxPayload - 1)}…`;
}

const EMBED_ACTION_FOOTER_RE =
  /\n\n\[domios:embed-action app="([a-z0-9][a-z0-9-]{0,63})" view="([a-z0-9][a-z0-9_-]{0,63})" action="([^"\r\n\]]{1,120})"](?:\n([^\r\n]+))?\s*$/;

/** Splits a formatted embed-action owner message into clean visible text + collapsed chip metadata. */
export function parseEmbedActionMessage(content: string): ParsedEmbedActionMessage | null {
  const match = EMBED_ACTION_FOOTER_RE.exec(content);
  if (!match) return null;
  const visibleText = content.slice(0, match.index).trimEnd();
  if (!visibleText) return null;
  const [, app, view, action, rawJson] = match;
  let payload: unknown = undefined;
  let payloadJson: string | null = null;
  if (rawJson && rawJson.trim()) {
    payloadJson = rawJson.trim();
    try {
      payload = JSON.parse(payloadJson);
    } catch {
      payload = payloadJson;
    }
  }
  return {
    visibleText,
    meta: { app, view, action, payload, payloadJson },
  };
}
