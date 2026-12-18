// OpenCode's MCP servers: the `mcp` object of the global and the project's opencode.json(c).

import type { HostIo, HostIoSteps } from "@codeterm/plugin-sdk";
import {
  joinPath, jsonDocument, stringMap, stringsOf,
  type McpDialect, type McpFields, type McpPlace, type McpSource, type Raw,
} from "../../provider-shared/mcpConfig";

/** The file OpenCode reads in one folder: the `.jsonc` one only when it is the one that exists. */
function* configIn(io: HostIo, folder: string): HostIoSteps<string> {
  const plain = joinPath(folder, "opencode.json");
  const commented = joinPath(folder, "opencode.jsonc");
  return !(yield* io.fs.fileExists(plain)) && (yield* io.fs.fileExists(commented)) ? commented : plain;
}

export function openCodeMcpDialect(io: HostIo): McpDialect {
  return {
    toggle: true,
    envHint: "Write {env:NAME} to use an environment variable.",

    *sources(place: McpPlace): HostIoSteps<McpSource[]> {
      const base = place.env("XDG_CONFIG_HOME") || joinPath(place.home, ".config");
      return [
        { scope: "user", path: yield* configIn(io, joinPath(base, "opencode")) },
        { scope: "project", path: yield* configIn(io, place.cwd) },
      ];
    },

    open: (_source, text) => jsonDocument(text, ["mcp"], { comments: true }),

    read(raw): McpFields {
      const [command, ...args] = stringsOf(raw.command);
      return {
        command,
        args,
        url: typeof raw.url === "string" ? raw.url : undefined,
        env: stringMap(raw.environment),
        headers: stringMap(raw.headers),
        envFrom: [],
        enabled: raw.enabled !== false,
      };
    },

    write(fields, previous) {
      const raw: Raw = { ...previous };
      if (fields.url) {
        delete raw.command;
        delete raw.environment;
        raw.type = "remote";
        raw.url = fields.url;
        if (Object.keys(fields.headers).length) raw.headers = fields.headers;
        else delete raw.headers;
      } else {
        delete raw.url;
        delete raw.headers;
        raw.type = "local";
        raw.command = [fields.command, ...fields.args];
        if (Object.keys(fields.env).length) raw.environment = fields.env;
        else delete raw.environment;
      }
      if (!fields.enabled) raw.enabled = false;
      else if (previous && "enabled" in previous) raw.enabled = true;
      return raw;
    },

    expand(value, place) {
      return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => place.env(name) ?? "");
    },
  };
}
