/** Human copy for why an agent turn stopped. Raw runtime reasons (from any provider or chat-backend plugin)
 *  map to a short title and what the person can do next; unknown reasons keep their own text. */
export interface TurnStopCopy {
  title: string;
  hint?: string;
  /** The raw reason, shown under "Details" when the title replaced it. */
  detail?: string;
  continuable: boolean;
}

const KNOWN: { test: RegExp; title: string; hint: string; continuable: boolean }[] = [
  { test: /token budget exhausted/i, title: "Token budget for this turn used up", hint: "Continue to give it a fresh budget, or start a new message. The per-turn budget is in the agent's profile under Settings › Plugins.", continuable: true },
  { test: /turn budget exhausted|max_turn_requests/i, title: "Step limit for this turn reached", hint: "Continue to let it keep going, or send a new message.", continuable: true },
  { test: /deadline budget exhausted|deadline exceeded/i, title: "Time limit for this turn reached", hint: "Continue to resume, or send a new message.", continuable: true },
  { test: /context window|context length|context_length_exceeded/i, title: "Conversation is too long for the model", hint: "Run /compact to shorten it, or start a new session.", continuable: false },
  { test: /compaction/i, title: "Couldn't shorten the conversation", hint: "Try /compact again, or start a new session.", continuable: false },
  { test: /^max_tokens$/i, title: "Stopped at output limit", hint: "Continue to let it finish.", continuable: true },
  { test: /response interrupted/i, title: "Response was interrupted", hint: "Continue to try again.", continuable: true },
];

export function describeTurnStop(raw: string | undefined, stopReason?: string): TurnStopCopy {
  const text = (raw ?? "").replace(/^Error:\s*/i, "").trim();
  if (stopReason === "refusal") return { title: "Agent refused this request", continuable: false };
  for (const source of [stopReason ?? "", text]) {
    const known = source && KNOWN.find((entry) => entry.test.test(source));
    if (known) return { title: known.title, hint: known.hint, detail: text && text !== known.title ? text : undefined, continuable: known.continuable };
  }
  return { title: text || "Stopped early", continuable: false };
}

/** True when an assistant row is only a runtime stop reason (older plugins wrote "Error: …" as prose). */
export function isBareTurnError(content: string): boolean {
  const text = content.trim();
  return /^Error:\s/.test(text) && text.length < 240 && !text.includes("\n") && KNOWN.some((entry) => entry.test.test(text));
}
