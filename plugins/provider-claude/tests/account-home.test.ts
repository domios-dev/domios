import assert from "node:assert/strict";
import { effectiveReadPath } from "../../provider-shared/readHome";
import { claudeSessionFilePath } from "../src/session";

for (const [home, fallback, suffix, separator, expected] of [
  [null, "/default/projects", "projects", "/", "/default/projects"],
  ["", "/default/projects", "projects", "/", "/default/projects"],
  ["/account/", null, "projects", "/", "/account/projects"],
  ["C:\\account", null, "projects", "\\", "C:\\account\\projects"],
] as const) assert.equal(effectiveReadPath(home, fallback, suffix, separator), expected);

(globalThis as any).host = {
  envGet: (key: string) => key === "CLAUDE_CONFIG_DIR" ? "/account" : null,
  platform: () => "linux",
  expandHome: () => "/default/projects",
};
assert.equal(claudeSessionFilePath("/work", "own"), "/account/projects/-work/own.jsonl");
console.log("account-home: passed");
