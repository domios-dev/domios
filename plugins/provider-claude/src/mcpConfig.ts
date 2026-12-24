// Claude Code's MCP servers: `.claude.json` for the user and for one project's private entries,
// `.mcp.json` for the entries a project shares.

import type { HostIoSteps } from "@codeterm/plugin-sdk";
import {
  isRecord, joinPath, jsonDocument, parseObject, refuse, stringMap, stringsOf,
  type McpDialect, type McpFields, type McpPlace, type McpSource, type Raw,
} from "../../provider-shared/mcpConfig";
import { claudeProjectKey } from "./preTrust";

const slashes = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

/** The file Claude Code keeps user and local servers in, following the account's config folder. */
export function claudeConfigFile(place: McpPlace): string {
  const own = place.configHome && slashes(place.configHome) !== slashes(joinPath(place.home, ".claude"))
    ? place.configHome
    : null;
  return joinPath(own ?? (place.env("CLAUDE_CONFIG_DIR") || place.home), ".claude.json");
}

function projectKey(root: Raw | undefined, place: McpPlace): string {
  const wanted = claudeProjectKey(place.cwd, place.windows);
  const same = (key: string) => place.windows
    ? slashes(key).toLowerCase() === slashes(wanted).toLowerCase()
    : slashes(key) === slashes(wanted);
  const projects = root?.projects;
  return (isRecord(projects) ? Object.keys(projects).find(same) : undefined) ?? wanted;
}

export const claudeMcpDialect: McpDialect = {
  toggle: false,
  toggleStatus: {
    path: claudeConfigFile,
    hint: "Enable or disable servers in a live Claude SDK session or from Claude’s /mcp menu.",
    read(text, place) {
      const base = text?.trim() ? text : "{}\n";
      const root = parseObject(base) ?? refuse("The settings file is not plain JSON. Edit it by hand.");
      const key = projectKey(root, place);
      const project = isRecord(root.projects) && Object.prototype.hasOwnProperty.call(root.projects, key)
        ? root.projects[key]
        : undefined;
      const stored = isRecord(project) ? project.disabledMcpServers : undefined;
      if (stored !== undefined && !Array.isArray(stored)) refuse("The settings file has an invalid disabled server list. Edit it by hand.");
      const disabled: unknown[] = stored ?? [];
      return (name) => !disabled.includes(name);
    },
  },
  envHint: "Write ${NAME} to use an environment variable.",

  *resolveCwd(io, cwd) {
    return (yield* io.fs.canonicalPath(cwd)) ?? refuse("This tab's working folder could not be resolved.");
  },

  // eslint-disable-next-line require-yield
  *sources(place): HostIoSteps<McpSource[]> {
    const config = claudeConfigFile(place);
    return [
      { scope: "user", path: config },
      { scope: "local", path: config },
      { scope: "project", path: joinPath(place.cwd, ".mcp.json") },
    ];
  },

  open(source, text, place) {
    const key = source.scope === "local" ? ["projects", projectKey(parseObject(text ?? ""), place), "mcpServers"] : ["mcpServers"];
    const document = jsonDocument(text, key);
    if (source.scope !== "project") {
      document.readOnly = "Claude manages this account file. Use Claude Code to change user or local server definitions.";
    }
    return document;
  },

  read(raw): McpFields {
    const url = typeof raw.url === "string" ? raw.url : undefined;
    return {
      command: typeof raw.command === "string" ? raw.command : undefined,
      args: stringsOf(raw.args),
      url,
      env: stringMap(raw.env),
      headers: stringMap(raw.headers),
      envFrom: [],
      enabled: true,
    };
  },

  write(fields, previous) {
    const raw: Raw = { ...previous };
    if (fields.url) {
      delete raw.command;
      delete raw.args;
      delete raw.env;
      raw.type = previous?.type === "sse" ? "sse" : "http";
      raw.url = fields.url;
      if (Object.keys(fields.headers).length) raw.headers = fields.headers;
      else delete raw.headers;
    } else {
      delete raw.url;
      delete raw.headers;
      raw.type = "stdio";
      raw.command = fields.command;
      raw.args = fields.args;
      if (Object.keys(fields.env).length) raw.env = fields.env;
      else delete raw.env;
    }
    return raw;
  },

  expand(value, place) {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => place.env(name) ?? fallback ?? "");
  },
};
