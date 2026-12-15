import { timestampMs } from "./time";
import type { NormalizedChatMessage } from "./types";

const COMMAND_TAG = /<command-(name|message|args)>([\s\S]*?)<\/command-\1>/g;
const ECHO_WINDOW_MS = 60_000;
/** A CLI records a command under its main name, whichever alias was typed. */
const COMMAND_ALIASES: Readonly<Record<string, string>> = { cost: "usage", stats: "usage", new: "clear", reset: "clear" };
const mainCommand = (text: string) => text.replace(/^\/([\w-]+)/, (typed, name: string) => COMMAND_ALIASES[name] ? `/${COMMAND_ALIASES[name]}` : typed);

/** The text the user typed, when `content` is nothing but the tagged record a CLI writes for a slash command. */
export function typedCommandText(content: string): string | null {
  if (!/^\s*<command-/.test(content)) return null;
  const tags = new Map([...content.matchAll(COMMAND_TAG)].map((match) => [match[1], match[2].trim()]));
  const name = tags.get("name")?.replace(/^\//, "");
  if (!name || content.replace(COMMAND_TAG, "").trim()) return null;
  return `/${name} ${tags.get("args") ?? ""}`.trim();
}

/**
 * A slash command can be in the transcript twice: as the message that was sent, and as the CLI's own record of it
 * under another id. Each sent message hides one such record close to it in time.
 */
export function withoutRepeatedCommands(rows: NormalizedChatMessage[]): NormalizedChatMessage[] {
  const typed = rows.map((row) => row.type === "user" ? typedCommandText(row.content) : null);
  if (typed.every((text) => text === null)) return rows;
  const hidden = new Set<number>();
  for (const [index, row] of rows.entries()) {
    const text = row.content.trim();
    if (row.type !== "user" || typed[index] !== null || !text.startsWith("/")) continue;
    const sentAt = timestampMs(row.timestamp);
    const record = typed.findIndex((command, at) => {
      const recordedAt = timestampMs(rows[at].timestamp);
      return command !== null && mainCommand(command) === mainCommand(text) && !hidden.has(at) && rows[at].sourceSessionId === row.sourceSessionId
        && sentAt != null && recordedAt != null && Math.abs(recordedAt - sentAt) <= ECHO_WINDOW_MS;
    });
    if (record >= 0) hidden.add(record);
  }
  return hidden.size ? rows.filter((_, index) => !hidden.has(index)) : rows;
}
