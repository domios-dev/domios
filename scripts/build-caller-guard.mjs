// Caller: scripts/build-caller-guard.sh; test node --test scripts/build-caller-guard.test.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REFUSAL_EXIT = 77;
export const REFUSAL_MESSAGE =
  "Workers don't compile Rust: commit and report selectors; the QA/build owner builds the wave (AGENTS.md Working loop)";

const RUST_COMPILE_OPERATIONS = new Set([
  'bootstrap', 'build', 'ci-cli-tests', 'ci-clippy', 'ci-tests', 'cli', 'cli-docs', 'clippy', 'dev', 'dev-back',
  'dev-link-measure', 'dev-server', 'dev-update-installer', 'docker-smoke-inputs', 'embedding-parity',
  'feature-cycle', 'install-local', 'lane-check', 'nextest', 'nextest-archive', 'process-probe', 'qa-batch',
  'qa-prep', 'release-arm64-compile', 'release-bundle', 'release-inputs', 'release-rust', 'test', 'test-one',
  'test:all', 'types-export', 'verify', 'worktree-check',
]);

// check-queue-probe only parses recorded compiler output.
export const isRustCompileOperation = (operation) =>
  RUST_COMPILE_OPERATIONS.has(operation) || (/^check($|-)/.test(operation) && operation !== 'check-queue-probe');

const isWorkerRole = (role) => ['worker', 'reviewer'].includes(String(role ?? '').toLowerCase());
// QA and release managers own the wave's canonical build even while task-bound.
const isBuildOwner = (tab) => ['qa', 'release_manager'].includes(String(tab.role_profile ?? '').toLowerCase());

// A utility shell carries no role of its own, so it answers for the tab that created it.
export function decideBuildCaller({ operation, tabId, env = {}, inspect }) {
  if (!isRustCompileOperation(operation) || !tabId) return 'allow';
  let id = tabId;
  for (let hop = 0; hop < 4 && id; hop += 1) {
    const tab = inspect(id);
    if (!tab) {
      return hop === 0 && isWorkerRole(env.CODETERM_ROLE) && env.CODETERM_TASK_ID ? 'refuse' : 'allow';
    }
    if (isWorkerRole(tab.role)) return tab.task_binding && !isBuildOwner(tab) ? 'refuse' : 'allow';
    if (tab.role || !tab.utility_created_at) return 'allow';
    id = tab.spawned_by_tab_id;
  }
  return 'allow';
}

export function inspectTab(id, env = process.env) {
  const cli = env.CODETERM_CLI_PATH || 'codeterm';
  const args = ['tab', 'inspect', '--json', '--tab', id];
  const script = cli.endsWith('.mjs');
  const result = spawnSync(script ? process.execPath : cli, script ? [cli, ...args] : args, {
    env, encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout).result?.[0] ?? null;
  } catch {
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const decision = decideBuildCaller({
    operation: process.argv[2] ?? '',
    tabId: process.env.CODETERM_TAB_ID,
    env: process.env,
    inspect: (id) => inspectTab(id),
  });
  if (decision === 'refuse') {
    console.error(REFUSAL_MESSAGE);
    process.exitCode = REFUSAL_EXIT;
  }
}
