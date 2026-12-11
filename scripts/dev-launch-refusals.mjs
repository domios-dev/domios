// Caller: build.sh dev --wait; scripts dev-launch-owner.mjs, build-incidents.test.mjs
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function timedTabRefusal(model, tabId) {
  const rows = [model?.result].flat();
  const tab = rows.find(row => (row?.tab_id ?? row?.id) === tabId);
  const duration = tab?.utility_deadline?.duration_ms;
  if (!duration) return null;
  return `ERROR: DEV_TAB_TIMED: tab ${tabId} has a ${Math.round(duration / 60000)}m command timeout, which would stop dev --wait. `
    + 'Use a `--purpose dev` tab without timeout: domios tab new --team <team-id> --purpose dev';
}

// Only an explicit not_found proves a tab is gone; any other failure stays unknown.
export function tabState(status, stdout) {
  if (status === 0) return 'open';
  try { return JSON.parse(stdout).error?.code === 'not_found' ? 'gone' : 'unknown'; }
  catch { return 'unknown'; }
}

export function recoveryCommand(environment, platform) {
  const { CODETERM_DEV_INSTANCE: instance, CODETERM_DEV_API_PORT: port } = environment;
  const windows = platform === 'win32';
  if (!instance) return windows ? './build.ps1 kill' : './build.sh kill';
  return windows
    ? `$env:CODETERM_DEV_INSTANCE='${instance}'; $env:CODETERM_DEV_API_PORT='${port ?? ''}'; ./build.ps1 kill`
    : `CODETERM_DEV_INSTANCE='${instance}' CODETERM_DEV_API_PORT='${port ?? ''}' ./build.sh kill`;
}

// The OS drops the lock with its holder, so a held lock is never reclaimed here: name its owner and the recovery.
export function busyLaunchMessage({ root, record, state, recovery }) {
  const owner = !record?.pid ? 'its owner is unrecorded'
    : `held by launcher pid ${record.pid}${record.tab ? ` started from tab ${record.tab} (${state === 'gone' ? 'gone' : state === 'open' ? 'still open' : 'state unknown'})` : ''}`;
  const cause = state === 'gone' ? ' The tab is gone but its detached DEV still holds the lock.' : '';
  return `DEV launch lock for ${root} is busy: ${owner}.${cause} Stop that DEV, then rerun: ${recovery}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let model = null;
  try { model = JSON.parse(readFileSync(0, 'utf8')); } catch {}
  const refusal = timedTabRefusal(model, process.argv[2]);
  if (refusal) {
    console.error(refusal);
    process.exitCode = 2;
  }
}
