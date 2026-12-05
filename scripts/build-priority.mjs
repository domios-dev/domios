#!/usr/bin/env node
// Caller: build-priority.sh; scripts build-priority.test.mjs
// Builds run at normal priority (owner). CODETERM_BUILD_PRIORITY=background lowers compile and test trees.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const BACKGROUND = new Set([
  'bootstrap', 'build', 'check', 'check-queue', 'check-tests', 'check-workspace', 'ci-cli-tests', 'ci-clippy',
  'ci-tests', 'clean', 'cli', 'cli-docs', 'dev-link-measure', 'dev-update-installer', 'docker-smoke-inputs',
  'embedding-parity', 'feature-cycle', 'fmt-check', 'frontend', 'frontend-build', 'lane-check', 'nextest',
  'nextest-archive', 'process-probe', 'qa-prep', 'release-arm64-compile', 'release-bundle', 'release-finalize',
  'release-inputs', 'release-preflight', 'release-rust', 'test', 'test-one', 'test:all', 'types-export', 'verify',
  'worktree-check',
]);
// These compile and then start a runtime from the same shell.
const HANDOFF = new Set(['dev', 'dev-server', 'install-local']);

// shell: lower build.sh and its tree. wrap: nice only the compilers, because Unix cannot raise a shell back.
export function buildPriorityPlan({ command, platform, env = {} }) {
  if (env.CODETERM_BUILD_PRIORITY !== 'background') return 'normal';
  if (BACKGROUND.has(command)) return 'shell';
  if (HANDOFF.has(command)) return platform === 'win32' ? 'shell' : 'wrap';
  return 'normal';
}

function setPriority(pid, priority) {
  try {
    os.setPriority(pid, priority);
    return true;
  } catch {
    return false;
  }
}

// The shared server spawns rustc itself, so its priority, not the client's, decides rustc's.
function sccachePids() {
  const windows = process.platform === 'win32';
  const result = windows
    ? spawnSync('tasklist', ['/FI', 'IMAGENAME eq sccache.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    : spawnSync('pgrep', ['-x', 'sccache'], { encoding: 'utf8' });
  const pattern = windows ? /^"sccache\.exe","(\d+)"/gm : /^(\d+)$/gm;
  return [...(result.stdout ?? '').matchAll(pattern)].map((match) => Number(match[1]));
}

function main([operation, argument]) {
  const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } = os.constants.priority;
  if (operation === 'plan') {
    console.log(buildPriorityPlan({ command: argument, platform: process.platform, env: process.env }));
  } else if (operation === 'lower') {
    const pid = Number(argument);
    // Prints "lowered" only when there is a normal priority to give back.
    if (os.getPriority(pid) === PRIORITY_NORMAL && setPriority(pid, PRIORITY_BELOW_NORMAL)) console.log('lowered');
  } else if (operation === 'restore') {
    if (!setPriority(Number(argument), PRIORITY_NORMAL)) process.exitCode = 1;
  } else if (operation === 'sccache') {
    const priority = argument === 'normal' ? PRIORITY_NORMAL : PRIORITY_BELOW_NORMAL;
    for (const pid of sccachePids()) setPriority(pid, priority);
  } else {
    console.error('Usage: build-priority.mjs plan <command> | lower <pid> | restore <pid> | sccache <normal|background>');
    process.exitCode = 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
