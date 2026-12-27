export type { ChatOrigin, SlashCommand } from "@codeterm/chat-core";
import type { ChatOrigin, SlashCommand } from "@codeterm/chat-core";
import { automationOrigin } from "@codeterm/chat-core";
import { systemOriginLabel } from "@codeterm/chat-core";
import { t } from "../i18n";

export interface PrefixMatch {
  origin: ChatOrigin;
  /** The user's actual message body with the wrapper stripped. May be
   *  empty for command-only entries. */
  body: string;
}

// Claude command wrappers — capture each tag individually.
const CMD_TAG_RE =
  /<(local-command-caveat|command-name|command-message|command-args|local-command-stdout)>([\s\S]*?)<\/\1>/g;

// Matches a bare /command line (new claude JSONL format).
const INLINE_CMD_RE = /^\/([\w-]+)\s*(.*)$/;

export function detectChatPrefix(content: string): PrefixMatch | null {
  return collectSlashCommands(content);
}

export function framePrefix(attrs: Record<string, string>, body: string, tip?: string | null): PrefixMatch | null {
  if (attrs.from === "plugin_config" && attrs.plugin) {
    return {
      origin: {
        kind: "plugin_config",
        pluginId: attrs.plugin,
        name: attrs.name ?? attrs.plugin,
      },
      body,
    };
  }
  if (attrs.from === "system_prompt") {
    return {
      origin: { kind: "system_prompt" },
      body,
    };
  }
  const automation = automationOrigin(attrs);
  if (automation) return { origin: automation, body };
  const from = attrs.from;
  if (from === "tab" || from === "report") {
    const mesh = attrs.mesh || attrs.peer;
    if (!attrs.tab && !mesh) return null;
    return {
      origin: {
        kind: "tab",
        title: attrs.label ?? (mesh ? t("Mesh · {id}", { id: mesh.slice(0, 10) }) : t("tab")),
        tabIdShort: attrs.tab ?? "",
        ...(attrs.model ? { model: attrs.model } : {}),
        ...(mesh ? { mesh } : {}),
        ...(from === "report" ? { report: true } : {}),
      },
      body,
    };
  }
  if (from === "telegram" && attrs.user) {
    return { origin: { kind: "telegram", userId: attrs.user, messageId: attrs.msg }, body };
  }
  if (from === "mesh") {
    const peerId = attrs.peer ?? attrs.mesh;
    if (peerId) {
      return {
        origin: {
          kind: "mesh",
          peerId,
          ...(attrs.label ? { label: attrs.label } : {}),
          ...(attrs.tab ? { tabIdShort: attrs.tab } : {}),
          ...(attrs.model ? { model: attrs.model } : {}),
        },
        body,
      };
    }
  }
  if (from === "neighbor" && attrs.friendship && attrs.message) {
    // The routed envelope carries ids as attributes and the reply instruction as the host tip; the body is only the friend's words.
    const kind = attrs.kind === "question" || attrs.kind === "answer" || attrs.kind === "refusal" ? attrs.kind : undefined;
    return {
      origin: {
        kind: "neighbor", friendshipId: attrs.friendship, message: attrs.message,
        ...(attrs.friend ? { friend: attrs.friend } : {}),
        ...(attrs.label ? { sender: attrs.label } : {}),
        ...(kind ? { messageKind: kind } : {}),
        ...(attrs.in_reply_to ? { inReplyTo: attrs.in_reply_to } : {}),
        ...(tip?.trim() ? { instruction: tip.trim() } : {}),
      },
      body: unescapeNeighborText(body),
    };
  }
  const headed = from === "neighbor" && attrs.friendship ? neighborHeader(body) : null;
  if (headed) {
    // A header-block frame: "Friend:", "Message:", "Kind:", "In reply to:" lines and the host's reply instruction, then the words.
    const kind = headed.fields.kind;
    return {
      origin: {
        kind: "neighbor", friendshipId: attrs.friendship,
        ...(headed.fields.message ? { message: headed.fields.message } : {}),
        ...(headed.fields.friend ? { friend: headed.fields.friend } : {}),
        ...(attrs.label ? { sender: attrs.label } : {}),
        ...(kind === "question" || kind === "answer" || kind === "refusal" ? { messageKind: kind } : {}),
        ...(headed.fields["in reply to"] ? { inReplyTo: headed.fields["in reply to"] } : {}),
        ...(headed.instruction || tip?.trim() ? { instruction: headed.instruction || tip!.trim() } : {}),
      },
      body: unescapeNeighborText(headed.body),
    };
  }
  if (from === "neighbor" && attrs.friendship) {
    // A named friend's plain frame opens with the host's one-paragraph instruction; the friend's words follow, escaped.
    const split = attrs.friend ? body.indexOf("\n\n") : -1;
    return {
      origin: {
        kind: "neighbor", friendshipId: attrs.friendship,
        ...(attrs.friend ? { friend: attrs.friend } : {}),
        ...(attrs.label ? { sender: attrs.label } : {}),
        ...(split >= 0 ? { instruction: unescapeNeighborText(body.slice(0, split)) } : {}),
      },
      body: unescapeNeighborText(split >= 0 ? body.slice(split + 2) : body),
    };
  }
  if (from === "pebble") {
    return attrs.plugin
      ? { origin: { kind: "plugin", pluginId: attrs.plugin, name: attrs.source }, body }
      : { origin: { kind: "pebble" }, body };
  }
  if (from === "plugin" && attrs.plugin) {
    return { origin: { kind: "plugin", pluginId: attrs.plugin }, body };
  }
  if (from === "app" && (attrs.app_id || attrs.app || attrs.title)) {
    const appId = attrs.app_id || attrs.app || "";
    const title = attrs.title || attrs.label || attrs.app || appId;
    return {
      origin: {
        kind: "app",
        ...(attrs.context ? { context: attrs.context } : {}),
        appId,
        ...(attrs.app ? { slug: attrs.app } : {}),
        title,
        ...(attrs.icon ? { icon: attrs.icon } : {}),
      },
      body,
    };
  }
  if (from === "cli") {
    return { origin: { kind: "system", context: "CLI" }, body };
  }
  if (from === "system" || from === "curator") {
    return { origin: { kind: "system", ...(attrs.context || from === "curator" ? { context: attrs.context ?? "curator" } : {}) }, body };
  }
  if (from === "reminder") {
    return {
      origin: {
        kind: "reminder",
        ...(attrs.label ? { whoSet: attrs.label } : {}),
        ...(attrs.tab ? { tab: attrs.tab } : {}),
        ...(attrs.model ? { model: attrs.model } : {}),
        ...(attrs.set_at ? { setAt: attrs.set_at } : {}),
        ...(attrs.fire_at ? { fireAt: attrs.fire_at } : {}),
        ...(attrs.id ? { id: attrs.id } : {}),
        ...(attrs.every_ms ? { everyMs: attrs.every_ms } : {}),
        ...(attrs.next_at ? { nextAt: attrs.next_at } : {}),
        ...(attrs.skipped ? { skippedTicks: attrs.skipped } : {}),
      },
      body,
    };
  }
  return null;
}

const NEIGHBOR_HEADER_KEYS = new Set(["friend", "friendship", "message", "kind", "in reply to"]);

/** A frame whose first paragraph opens with "Friend:" carries its ids as header lines; other lines of that paragraph are
 *  the host's instruction. Quoted values read as written. */
function neighborHeader(body: string): { fields: Record<string, string>; instruction: string; body: string } | null {
  const split = body.indexOf("\n\n");
  const head = split >= 0 ? body.slice(0, split) : body;
  if (!/^Friend:\s/.test(head)) return null;
  const fields: Record<string, string> = {};
  const instruction: string[] = [];
  for (const line of head.split("\n")) {
    const match = /^([A-Za-z][A-Za-z ]*):\s*(.*)$/.exec(line);
    const key = match?.[1].toLowerCase();
    if (match && key && NEIGHBOR_HEADER_KEYS.has(key)) fields[key] = unquote(match[2].trim());
    else if (line.trim()) instruction.push(line.trim());
  }
  return { fields, instruction: instruction.join(" "), body: split >= 0 ? body.slice(split + 2) : "" };
}

function unquote(value: string): string {
  if (!value.startsWith("\"")) return value;
  try { const parsed: unknown = JSON.parse(value); return typeof parsed === "string" ? parsed : value; } catch { return value; }
}

/** The host escapes a friend's text for the frame; the chat shows it as written. */
function unescapeNeighborText(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function collectSlashCommands(content: string): PrefixMatch | null {
  // Collect all known tag blocks in document order, preserving position.
  type Tag = { kind: string; value: string; start: number };
  const tags: Tag[] = [];
  CMD_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CMD_TAG_RE.exec(content)) !== null) {
    tags.push({ kind: m[1], value: m[2], start: m.index });
  }

  // If no tags AND no inline /cmd line → plain user message.
  const hasInlineCmd = /^\s*\/[a-zA-Z][\w-]*(?:\s|$)/m.test(content);
  if (tags.length === 0 && !hasInlineCmd) return null;

  // Strip all known tags + the noise "No response requested." marker.
  CMD_TAG_RE.lastIndex = 0;
  const stripped = content
    .replace(CMD_TAG_RE, "")
    .replace(/^\s*No response requested\.\s*$/gm, "")
    .trim();

  // Separate remaining lines into /cmd lines vs body text.
  const lines = stripped.split("\n").map((l) => l.trim()).filter(Boolean);
  const inlineCommands: Array<{ name: string; args?: string }> = [];
  const bodyParts: string[] = [];
  for (const line of lines) {
    const mc = INLINE_CMD_RE.exec(line);
    if (mc) {
      inlineCommands.push({
        name: `/${mc[1]}`,
        args: mc[2].trim() || undefined,
      });
    } else {
      bodyParts.push(line);
    }
  }

  // Extract structured tags from original scan.
  const stdouts = tags
    .filter((t) => t.kind === "local-command-stdout")
    .map((t) => t.value.trim())
    .filter(Boolean);

  const commandNames = tags.filter((tag) => tag.kind === "command-name").map((tag) => tag.value.trim());
  const commandArgs = tags.filter((tag) => tag.kind === "command-args").map((tag) => tag.value.trim());

  let commands: SlashCommand[];
  if (inlineCommands.length > 0) {
    // New format: /cmd lines outside any wrapper, paired with stdouts by order.
    commands = inlineCommands.map((c, i) => ({
      ...c,
      stdout: stdouts[i] || undefined,
    }));
    // Trailing extra stdouts that had no /cmd line → surface with Claude's real wrapper tag, so the UI doesn't invent a generic "(output)" label.
    for (let i = inlineCommands.length; i < stdouts.length; i++) {
      commands.push({ name: "local-command-stdout", stdout: stdouts[i] });
    }
  } else if (commandNames.length > 0) {
    commands = commandNames.map((name, index) => ({
      name: name.startsWith("/") ? name : `/${name}`,
      args: commandArgs[index] || undefined,
      stdout: stdouts[index] || undefined,
    }));
  } else if (stdouts.length > 0) {
    // Orphan stdouts with no command association.
    commands = stdouts.map((s) => ({ name: "local-command-stdout", stdout: s }));
  } else {
    commands = [];
  }

  if (commands.length === 0 && bodyParts.length === 0) return null;

  return {
    origin: { kind: "command", commands },
    body: bodyParts.join("\n"),
  };
}

/**
 * Build a display label for an origin (e.g. "Torvalds", "Telegram 123…").
 * Keep short so the chat header doesn't sprawl.
 */
export function labelFor(origin: ChatOrigin): string {
  switch (origin.kind) {
    case "tab":
      return origin.title || "tab";
    case "telegram":
      return `Telegram · ${origin.userId.slice(0, 12)}`;
    case "pebble":
      return "Pebble";
    case "plugin":
      return origin.name || origin.pluginId;
    case "app":
      return origin.context === "area-question" ? `${origin.title} · Area question` : origin.title;
    case "mesh":
      return origin.label?.trim() || `Mesh · ${origin.peerId.slice(0, 10)}`;
    case "neighbor":
      return `From ${origin.friend ?? "a friend"} via Neighbors`;
    case "service":
      return `${origin.service} · ${origin.userId.slice(0, 12)}`;
    case "plugin_config":
      return `Configure · ${origin.name}`;
    case "system":
      return systemOriginLabel(origin.context);
    case "automation":
      return `${origin.source === "utility" ? origin.purpose ?? "shell" : origin.source} · ${origin.name}`;
    case "system_prompt":
      return "System prompt";
    case "reminder":
      return origin.whoSet ? `Reminder · ${origin.whoSet}` : "Reminder";
    case "command":
      return origin.commands.length === 1
        ? origin.commands[0].name
        : `${origin.commands.length} commands`;
  }
}
