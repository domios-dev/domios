export interface SlashCommandSuggestion {
  name: string;
  description: string;
  argumentHint?: string;
}

export const CLAUDE_SLASH_COMMANDS: SlashCommandSuggestion[] = [
  { name: "/model",   description: "Switch model for this session" },
  { name: "/compact", description: "Compact the conversation context" },
  { name: "/clear",   description: "Clear conversation" },
  { name: "/agents",  description: "Manage agents" },
  { name: "/skills",  description: "Browse skills" },
  { name: "/config",  description: "Open config" },
  { name: "/help",    description: "Show help" },
  { name: "/add-dir", description: "Add a working directory" },
  { name: "/exit",    description: "Exit claude" },
  { name: "/login",   description: "Log in / refresh credentials" },
  { name: "/cost",    description: "Show token cost so far" },
  { name: "/status",  description: "Show status" },
];

export function filterSlashCommands(prefix: string, commands: SlashCommandSuggestion[] = CLAUDE_SLASH_COMMANDS): SlashCommandSuggestion[] {
  const needle = prefix.toLowerCase();
  const matches = (needle: string) => commands.filter((c) => c.name.toLowerCase().startsWith(needle));
  if (prefix.startsWith("$")) return matches(needle);
  // "/" finds everything; names that are written with "$" follow the commands.
  return prefix.startsWith("/") ? [...matches(needle), ...matches(`$${needle.slice(1)}`)] : [];
}

/** A provider writes a name with its own sign when it is not a "/" command. */
export function commandSuggestions(commands: readonly { name: string; description: string; argumentHint?: string }[]): SlashCommandSuggestion[] {
  return commands.map(({ name, description, argumentHint }) => ({ name: name.startsWith("$") ? name : `/${name}`, description, argumentHint }));
}
