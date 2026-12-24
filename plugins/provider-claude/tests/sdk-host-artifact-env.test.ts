import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { buildTurnQueryOptions } from "../sdk-host/controls.mjs";
import { applySdkArtifactEnv, buildScopedSdkEnv } from "../sdk-host/environment.mjs";

const root = path.join(os.tmpdir(), "claude-artifact-fixture");
const home = path.join(root, "home");
const account = path.join(root, "account");
const cwd = path.join(root, "workspace");
const userSettings = path.join(home, ".claude", "settings.json");
const accountSettings = path.join(account, "settings.json");
const projectSettings = path.join(cwd, ".claude", "settings.json");
const localSettings = path.join(cwd, ".claude", "settings.local.json");

function expectArtifact(
  expected: "0" | "1",
  settings: Array<[string, boolean | string]> = [],
  { configDir, env = {}, workingDir = cwd, metadata = new Map<string, string | null>() }: {
    configDir?: string;
    env?: Record<string, string>;
    workingDir?: string;
    metadata?: Map<string, string | null>;
  } = {},
) {
  const files = new Map(settings.map(([file, enabled]) => [
    file,
    typeof enabled === "boolean" ? JSON.stringify({ enableArtifact: enabled }) : enabled,
  ]));
  const fsPort = {
    readFileSync(file: string) {
      const content = files.get(file) ?? metadata.get(file);
      if (content === undefined || content === null) throw new Error("Missing fixture file");
      return content;
    },
    lstatSync(file: string) {
      if (!metadata.has(file)) return undefined;
      const directory = metadata.get(file) === null;
      return { uid: process.getuid?.(), isDirectory: () => directory, isFile: () => !directory };
    },
  };
  const scopedEnv = buildScopedSdkEnv({ HOME: home, ...env }, { configDir });
  const originalEnv = { ...scopedEnv };
  const queryEnv = applySdkArtifactEnv(scopedEnv, { cwd: workingDir, fsPort });
  const options = buildTurnQueryOptions({
    session: { cwd: workingDir, allowedTools: [], disallowedTools: [], systemPrompt: "" },
    sessionBindingOptions: {},
    promptSuggestionsEnabled: false,
    executablePath: null,
    scopedEnv: queryEnv,
    abortController: new AbortController(),
    canUseTool: async () => ({ behavior: "deny" }),
  });
  assert.equal(options.env.CLAUDE_CODE_ARTIFACT, expected);
  assert.equal(options.settings.enableArtifact, expected === "1" ? true : undefined);
  assert.deepEqual(scopedEnv, originalEnv);
}

expectArtifact("1");
expectArtifact("1", [[localSettings, "{invalid"]]);
expectArtifact("0", [[userSettings, false]]);
expectArtifact("0", [[userSettings, true], [projectSettings, false]]);
expectArtifact("0", [[projectSettings, true], [localSettings, false]], { env: { CLAUDE_CODE_ARTIFACT: "1" } });
expectArtifact("1", [[userSettings, false], [projectSettings, false], [localSettings, true]]);
expectArtifact("0", [[localSettings, true]], { env: { CLAUDE_CODE_ARTIFACT: "0" } });
expectArtifact("0", [], { env: { claude_code_artifact: "0" } });
expectArtifact("0", [[userSettings, true], [accountSettings, false]], { configDir: account });
expectArtifact("1", [[userSettings, false]], { configDir: account });

if (process.platform !== "win32") {
  const workingDir = path.join(cwd, "nested");
  expectArtifact("0", [[localSettings, false]], {
    workingDir,
    metadata: new Map([[cwd, null], [path.join(cwd, ".git"), null], [path.join(cwd, ".claude"), null]]),
  });

  const worktree = path.join(root, "worktree");
  const gitDir = path.join(cwd, ".git", "worktrees", "lane");
  expectArtifact("0", [[localSettings, false]], {
    workingDir: worktree,
    metadata: new Map([
      [cwd, null],
      [path.join(cwd, ".claude"), null],
      [path.join(cwd, ".git"), null],
      [worktree, null],
      [path.join(worktree, ".git"), `gitdir: ${gitDir}\n`],
      [path.join(gitDir, "commondir"), "../..\n"],
    ]),
  });
}

console.log("sdk-host-artifact-env.test.ts: all assertions passed");
