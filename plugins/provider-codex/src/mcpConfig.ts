// Codex's MCP servers: the `[mcp_servers.*]` tables of the account's and the project's config.toml.

import type { HostIoSteps } from "@codeterm/plugin-sdk";
import {
  isRecord, joinPath, stringMap, stringsOf,
  type McpDialect, type McpFields, type McpPlace, type McpSource, type Raw,
} from "../../provider-shared/mcpConfig";
import { readToml, replaceTomlTable, sameValue, setTomlValue, writeTomlTable, type TomlTable } from "../../provider-shared/tomlDocument";

function userConfig(place: McpPlace): string {
  return joinPath(place.configHome || place.env("CODEX_HOME") || joinPath(place.home, ".codex"), "config.toml");
}

function set(raw: Raw, key: string, value: unknown): void {
  const empty = value === undefined
    || (Array.isArray(value) && !value.length)
    || (isRecord(value) && !Object.keys(value).length);
  if (empty) delete raw[key];
  else raw[key] = value;
}

export const codexMcpDialect: McpDialect = {
  toggle: true,
  envHint: "Leave a value empty to pass that variable through from your environment.",

  // eslint-disable-next-line require-yield
  *sources(place): HostIoSteps<McpSource[]> {
    const user = userConfig(place);
    const project = joinPath(place.cwd, ".codex", "config.toml");
    const slashes = (path: string) => path.replace(/\\/g, "/");
    return [
      { scope: "user", path: user },
      ...(slashes(project) === slashes(user) ? [] : [{ scope: "project" as const, path: project }]),
    ];
  },

  open(_source, text) {
    const file = readToml(text ?? "");
    const table = file.data.mcp_servers;
    const servers = isRecord(table) ? (table as unknown as Record<string, Raw>) : {};
    return {
      servers,
      replace(name, raw) {
        const path = ["mcp_servers", name];
        const current = servers[name];
        // Switching on or off touches that one key, so comments inside the entry stay.
        if (current && raw && typeof raw.enabled === "boolean" && sameValue({ ...current, enabled: raw.enabled }, raw)) {
          return setTomlValue(text ?? "", path, "enabled", raw.enabled);
        }
        return replaceTomlTable(text ?? "", path, raw as TomlTable | null);
      },
      lostComments: (after) => readToml(after).comments < file.comments,
      show: (name, raw) => writeTomlTable(["mcp_servers", name], raw as TomlTable).trimEnd(),
    };
  },

  read(raw): McpFields {
    return {
      command: typeof raw.command === "string" ? raw.command : undefined,
      args: stringsOf(raw.args),
      url: typeof raw.url === "string" ? raw.url : undefined,
      env: stringMap(raw.env),
      headers: stringMap(raw.http_headers),
      envFrom: stringsOf(raw.env_vars),
      cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
      enabled: raw.enabled !== false,
    };
  },

  write(fields, previous) {
    const raw: Raw = { ...previous };
    if (fields.url) {
      for (const key of ["command", "args", "env", "env_vars"]) delete raw[key];
      raw.url = fields.url;
      set(raw, "http_headers", fields.headers);
    } else {
      delete raw.url;
      delete raw.http_headers;
      const kept = stringMap(previous?.env);
      // A new variable without a value is forwarded from the environment rather than set to nothing.
      const forwarded = Object.keys(fields.env).filter((name) => fields.env[name] === "" && !(name in kept));
      const names = [...new Set([...fields.envFrom, ...forwarded])].filter((name) => !fields.env[name]);
      const structured = Array.isArray(previous?.env_vars) ? previous.env_vars.filter(isRecord) : [];
      raw.command = fields.command;
      set(raw, "args", fields.args);
      set(raw, "env", Object.fromEntries(Object.entries(fields.env).filter(([name]) => !forwarded.includes(name))));
      set(raw, "env_vars", [...structured, ...names]);
    }
    if (!fields.enabled) raw.enabled = false;
    else if (previous && "enabled" in previous) raw.enabled = true;
    return raw;
  },
};
