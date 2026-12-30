import {bashInterpreter} from '../../scripts/bash-interpreter.mjs';
import {existsSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {FAKE_PROVIDERS, requireBackings, verdict, identityVerdict, failureReason, requireRestart, historyMatches, synthesizeHistory, capturedUnavailable, capturedFailedLaunch, fakeBinaryVerdict} from './model.mjs';
import {unavailableVerdict, failedLaunchVerdict} from './unavailable.mjs';
import {ACP_FIXTURE_PROFILE, acpAttachVerdict, acpHistoryVerdict, acpHostOnly, acpProfileRegistration, stageAcpProfile} from './acp.mjs';
import {formatPath, planTeamVerdict, planTextVerdict} from './plans.mjs';
import {claudeExpectedHistory} from './claude.mjs';
import {isDeepStrictEqual} from 'node:util';
import {cliResult} from './cli-result.mjs';
import {CONNECT_SCRIPT, devApi, isolatedConnection} from './transport.mjs';
import {Events} from '../core-journeys/lib/env.mjs';
import {observe, touchesTab} from '../core-journeys/lib/wait.mjs';
import {installedPluginChat, MAX_PLUGIN_CHAT_RESPONSE, pluginChatBundle, pluginChatMap, requirePluginChatBundle,
  verifyPluginChatHistory} from './plugin-chat-fixture.mjs';

import {run as exec} from './process.mjs';
const [file, expectedBuild, root, deadlineRaw = '90', mode = 'verify'] = process.argv.slice(2);
const deadlineSeconds = Number(deadlineRaw);
if (!file || !expectedBuild || !root || !Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0 || deadlineSeconds > 120) {
  throw new Error('Usage: node replay.mjs DESK_JSON BUILD_SHA FIXTURE_ROOT [DEADLINE_SECONDS<=120]');
}
const fixtureBytes = readFileSync(file);
const fixtureDigest = createHash('sha256').update(fixtureBytes).digest('hex');
const document = JSON.parse(fixtureBytes);
const expected = requireBackings(document);
const pluginMap = pluginChatMap(expected, document);
const active = expected.filter(tab => !capturedUnavailable(document, tab) && !capturedFailedLaunch(document, tab));
const passive = expected.filter(tab => capturedUnavailable(document, tab));
const failedLaunches = expected.filter(tab => capturedFailedLaunch(document, tab));
const benchLib = fileURLToPath(new URL('../_lib/lib.sh', import.meta.url));
const deadline = performance.now() + deadlineSeconds * 1000;
async function dc(...args) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new Error('bounded replay deadline elapsed');
  return cliResult(exec, bashInterpreter(), ['-c', 'source "$1"; shift; dc "$@"', 'upgrade-restore', benchLib, ...args],
    {timeout: remaining, maxBuffer: 32 * 1024 * 1024});
}
const connection = await exec(bashInterpreter(), ['-c', CONNECT_SCRIPT, 'upgrade-restore', benchLib],
  {timeout: Math.max(1, Math.ceil(deadline - performance.now())), maxBuffer: 1024 * 1024});
const dev = isolatedConnection(JSON.parse(connection.stdout.trim().split('\n').at(-1)));
const daemon = devApi(dev, deadline);
async function fixtureChatPost(tabId, action, body) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new Error('bounded replay deadline elapsed');
  const path = `/api/tabs/${encodeURIComponent(tabId)}/chat-raw/${action}`;
  const headers = {Authorization: `Bearer ${dev.token}`, 'Content-Type': 'application/json'};
  const response = await fetch(new URL(path, dev.url), {headers, redirect: 'error',
    method: 'POST', body: JSON.stringify(body),
    signal: AbortSignal.timeout(remaining)});
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Fixture chat ${action} failed with HTTP ${response.status}`);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > MAX_PLUGIN_CHAT_RESPONSE) throw new Error('Fixture chat reply exceeded its wire budget');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}
const currentHealth = await daemon.health();
if (currentHealth.instance?.name !== dev.instance) throw new Error('Daemon instance differs from the resolved DEV instance');
if (currentHealth.build_sha !== expectedBuild) throw new Error('Running full build SHA differs from required replay SHA');
const providers = await daemon.providers();
const pluginBundle = pluginChatBundle([...pluginMap.values()], document.histories);
const pluginDirectory = pluginBundle && join(resolve(root), pluginBundle.id);
if (active.some(tab => tab.chatbackend_plugin_id && !FAKE_PROVIDERS.includes(tab.agent_type)
  && !pluginMap.has(tab.tab_id))) throw new Error('Stage and verify require a prepared offline chat fixture');
const originalPluginIds = new Set([...pluginMap.values()].map(row => row.original_plugin.toLowerCase()));
for (const tab of passive) {
  if (tab.chatbackend_plugin_id && !FAKE_PROVIDERS.includes(tab.agent_type)) originalPluginIds.add(tab.chatbackend_plugin_id.toLowerCase());
}
if (originalPluginIds.size) {
  const plugins = await dc('plugin', 'list', '--json');
  if (plugins.some(row => originalPluginIds.has(row.id.toLowerCase()))
    || providers.some(row => originalPluginIds.has(row.id.toLowerCase()))) {
    throw new Error('An original plugin chat provider is available in replay DEV');
  }
}
const acpActive = active.filter(tab => tab.agent_type === 'acp');
const acpProfile = acpActive.length ? JSON.parse(readFileSync(join(root, 'acp-profile.json'), 'utf8')) : null;
if (acpProfile && (acpProfile.name !== ACP_FIXTURE_PROFILE || !acpProfile.args?.length
  || realpathSync(acpProfile.args[0]) !== realpathSync(fileURLToPath(new URL('./fake-acp.mjs', import.meta.url)))
  || acpActive.some(tab => tab.agent_identity?.agent_runtime_config?.launchProfile !== ACP_FIXTURE_PROFILE))) {
  throw new Error('Fake ACP backing is not the prepared fixture profile');
}
// ACP launches through its stage-registered absolute command, never the provider's PATH binary.
for (const providerId of new Set(expected.filter(tab => !capturedFailedLaunch(document, tab) && FAKE_PROVIDERS.includes(tab.agent_type)
  && tab.agent_type !== 'acp').map(tab => tab.agent_type))) {
  const provider = providers.find(row => row.id === providerId);
  const executable = process.platform === 'win32' ? `${providerId}.cmd` : providerId;
  const mockBinary = join(resolve(root), 'bin', executable);
  const refusal = fakeBinaryVerdict(provider, providerId, mockBinary, realpathSync);
  if (refusal) throw new Error(refusal);
}
if (mode === 'stage') {
  if (pluginBundle) {
    requirePluginChatBundle(pluginDirectory, pluginBundle);
    if (await installedPluginChat(dc, pluginBundle)) throw new Error('Offline chat fixture requires a fresh DEV instance');
  }
  await dc('config', 'set', 'general_agent.enabled', 'false', '--json');
  let installed = false;
  const {registered, imported} = await (async () => {
    try {
      if (pluginBundle) {
        await dc('plugin', 'install', '--from-dir', pluginDirectory, '--json');
        installed = true;
        if (!await installedPluginChat(dc, pluginBundle)) throw new Error('Offline chat fixture installation missing');
      }
      return await stageAcpProfile(acpProfile,
        providers.find(row => row.id === 'acp')?.agent_runtime?.launchProfiles, dc, async () => {
          const imported = await dc('sessions', 'backups', 'import', '--file', file, '--json');
          if (imported.imported_tabs !== expected.length || imported.restart_required !== true) {
            throw new Error('Import lost tabs or omitted the required restart acknowledgement');
          }
          if (!imported.boot_id) throw new Error('Import omitted the daemon boot identity');
          return imported;
        });
    } catch (error) {
      if (installed) await dc('plugin', 'remove', pluginBundle.id, '--force', '--json').catch(() => {});
      throw error;
    }
  })();
  writeFileSync(join(root, 'stage-result.json'), JSON.stringify({...imported,
    fixture_sha256: fixtureDigest, build_sha: currentHealth.build_sha,
    ...(pluginBundle ? {offline_chat_fixture: pluginBundle.id} : {}),
    ...(acpProfile ? {acp_profile: acpProfile, acp_profile_registered: registered} : {})}, null, 2));
  console.log(JSON.stringify(imported));
  process.exit(0);
}
if (mode !== 'verify') throw new Error('Unknown replay mode');
const staged = JSON.parse(readFileSync(join(root, 'stage-result.json'), 'utf8'));
requireRestart(staged, currentHealth.boot_id, fixtureDigest);
if (pluginBundle && (staged.offline_chat_fixture !== pluginBundle.id || !await installedPluginChat(dc, pluginBundle))) {
  throw new Error('Offline chat fixture was not staged or changed after restart');
}
if (acpProfile && (!staged.acp_profile_registered || !isDeepStrictEqual(staged.acp_profile, acpProfile)
  || acpProfileRegistration(providers.find(row => row.id === 'acp')?.agent_runtime?.launchProfiles, acpProfile) !== 'reuse')) {
  throw new Error('Fake ACP profile was not registered when the fixture was staged');
}
const beforeActivation = new Map(await Promise.all([...pluginMap].map(async ([id]) => [id, await daemon.inspect(id)])));
function fixtureVerdict(tab, actual, binding) {
  if (!binding) return verdict(tab, actual);
  const identity = identityVerdict({...tab, agent_session_id: binding.activated_session}, actual);
  if (identity) return identity;
  const ready = actual.backing?.kind === 'chat_backend' && actual.backing.plugin_id === binding.fixture_plugin
    && actual.backing.session_id === binding.activated_session && !actual.pty_id && actual.frozen === false
    && actual.boot_stage === 'agent_ready' && actual.session_binding_nonce
    && actual.session_binding_nonce === actual.reported_session_binding_nonce;
  return {tab_id: tab.tab_id, ready: Boolean(ready), reason: ready
    ? 'offline fixture activated the exact tab with authoritative binding'
    : 'offline fixture activation is not yet attested'};
}

const results = await Promise.all(active.map(async tab => {
  const binding = pluginMap.get(tab.tab_id);
  const before = beforeActivation.get(tab.tab_id);
  if (binding) {
    const stagedBinding = before?.backing?.kind === 'chat_backend' && before.backing.plugin_id === binding.fixture_plugin
      && before.backing.session_id === binding.staged_session && !before.pty_id && !before.reported_session_binding_nonce
      && before.agent_session_id === binding.staged_session;
    if (!stagedBinding && !fixtureVerdict(tab, before, binding).ready) {
      return {tab_id: tab.tab_id, ready: false, reason: 'offline chat has neither its staged binding nor its first activation'};
    }
  }
  const events = new Events(dev, AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))));
  try {
    await events.open();
    await daemon.select(tab.tab_id);
    await observe({events, filter: touchesTab(tab.tab_id), label: `tab=${tab.tab_id}: restored runtime readiness`,
      read: () => daemon.inspect(tab.tab_id),
      judge: actual => {
        const result = fixtureVerdict(tab, actual, binding);
        if (result.ready) return {done: actual};
        if (result.terminal || actual?.agent_runtime_state?.state === 'degraded' || actual?.boot_stage === 'spawn_failed') {
          return {fail: result.reason};
        }
        return {pending: `tab=${tab.tab_id}: ${result.reason}`};
      },
    });
    const history = document.histories.find(history => history.tab_id === tab.tab_id);
    let pluginHistory;
    if (binding) {
      const subscriptionId = `upgrade-restore-${tab.tab_id}`;
      try {
        const start = await fixtureChatPost(tab.tab_id, 'start', {host_transcript: true, subscriptionId});
        pluginHistory = await verifyPluginChatHistory(binding, history.shape, start,
          (epoch, beforeId) => fixtureChatPost(tab.tab_id, 'page', {
            host_transcript: true, epoch, target: {kind: 'before', id: beforeId},
          }));
      } finally {
        await fixtureChatPost(tab.tab_id, 'stop', {subscriptionId}).catch(() => {});
      }
    } else if (tab.agent_type) {
      const chat = await daemon.chat(tab.tab_id);
      const messages = chat.messages ?? [];
      if (tab.agent_type === 'acp') {
        const missing = acpHistoryVerdict(tab, history, messages);
        if (missing) return missing;
      } else {
        const rows = tab.agent_type === 'claude' ? claudeExpectedHistory(history.shape) : synthesizeHistory(history.shape);
        for (const row of rows) {
          const observed = messages.find(message => message.id === row.id);
          if (!historyMatches(row, observed)) {
            return {tab_id: tab.tab_id, ready: false, reason: `restored history missing or truncated at item ${row.id}`};
          }
        }
      }
    }
    const record = await daemon.inspect(tab.tab_id);
    const result = fixtureVerdict(tab, record, binding);
    const live = document.live_tab_metadata.find(row => row.tab_id === tab.tab_id);
    if (live && (live.hidden !== record?.hidden || live.show_in_tabbar !== record?.show_in_tabbar)) {
      return {tab_id: tab.tab_id, ready: false, reason: 'hidden/tabbar visibility changed after restore'};
    }
    if (tab.agent_type === 'acp') {
      return {...result, acp_host_only: acpHostOnly(document.histories.find(row => row.tab_id === tab.tab_id).shape)};
    }
    return binding ? {...result, offline_chat_binding: binding,
      activation_observed: before.backing.session_id === binding.activated_session ? 'startup' : 'verify',
      ...pluginHistory} : result;
  } catch (error) {
    return {tab_id: tab.tab_id, ready: false, reason: failureReason(error)};
  } finally {
    events.close();
  }
}));
const trace = readFileSync(join(root, 'provider-trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const claudeTracePath = join(root, 'claude-trace.jsonl');
const claudeTrace = existsSync(claudeTracePath)
  ? readFileSync(claudeTracePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  : [];
const shellTracePath = join(root, 'shell-trace.jsonl');
const shellTrace = existsSync(shellTracePath)
  ? readFileSync(shellTracePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  : [];
for (const tab of active.filter(tab => !tab.agent_type && !tab.surface)) {
  const actual = await daemon.inspect(tab.tab_id);
  const launches = shellTrace.filter(row => row.tab_id === tab.tab_id && row.cwd === actual.cwd
    && row.nonce && row.nonce === actual.session_binding_nonce);
  let live = false;
  for (const launch of launches) {
    try { process.kill(launch.pid, 0); live = true; } catch {}
  }
  if (!live) results.push({tab_id: tab.tab_id, ready: false, reason: 'fixture shell has no live own-session PTY process'});
}
for (const tab of active.filter(tab => tab.agent_type)) {
  const session = tab.claude_session_id ?? tab.agent_session_id;
  if (tab.agent_type === 'codex' && !trace.some(row => row.thread_id === session && row.method === 'thread/turns/list')) {
    results.push({tab_id: tab.tab_id, ready: false, reason: 'history backing was not consumed by restored runtime'});
  }
  if (tab.agent_type === 'acp') {
    const detached = acpAttachVerdict(tab, await daemon.inspect(tab.tab_id), trace, pid => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    if (detached) results.push(detached);
  }
  if (tab.agent_type === 'claude') {
    const actual = await daemon.inspect(tab.tab_id);
    const launches = claudeTrace.filter(row => row.session_id === session && row.cwd === actual.cwd && row.pid);
    let live = false;
    for (const launch of launches) {
      try { process.kill(launch.pid, 0); live = true; } catch {}
    }
    if (!live) results.push({tab_id: tab.tab_id, ready: false,
      reason: 'fake Claude did not resume its own isolated session backing'});
  }
}
const preservedUnavailable = await Promise.all(passive.map(async tab => {
  try {
    const actual = await daemon.inspect(tab.tab_id);
    const result = unavailableVerdict(document, tab, actual, trace);
    const live = document.live_tab_metadata.find(row => row.tab_id === tab.tab_id);
    if (live && (live.hidden !== actual?.hidden || live.show_in_tabbar !== actual?.show_in_tabbar)) {
      return {...result, preserved: false, reason: 'hidden/tabbar visibility changed after restore'};
    }
    return result;
  } catch (error) {
    return {tab_id: tab.tab_id, bucket: 'preserved-unavailable', preserved: false, reason: failureReason(error)};
  }
}));
const preservedFailedLaunches = await Promise.all(failedLaunches.map(async tab => {
  try {
    const actual = await daemon.inspect(tab.tab_id);
    const result = failedLaunchVerdict(document, tab, actual, [...trace, ...claudeTrace, ...shellTrace]);
    const live = document.live_tab_metadata.find(row => row.tab_id === tab.tab_id);
    if (live && (live.hidden !== actual?.hidden || live.show_in_tabbar !== actual?.show_in_tabbar)) {
      return {...result, preserved: false, reason: 'hidden/tabbar visibility changed after restore'};
    }
    return result;
  } catch (error) {
    return {tab_id: tab.tab_id, bucket: 'preserved-failed-launch', preserved: false, reason: failureReason(error)};
  }
}));
const restoredPlans = new Map();
for (const plan of document.plans.filter(plan => plan.team_id
  || document.replay_detached_team_plans?.some(row => row.plan_id === plan.id))) {
  try {
    restoredPlans.set(plan.id, await daemon.plan(plan.id));
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}
const planTeams = planTeamVerdict(document, restoredPlans);
const fullPlans = new Map();
for (const id of new Set((document.replay_truncated_plan_text ?? []).map(row => row.plan_id))) {
  try {
    fullPlans.set(id, await daemon.plan(id, true));
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}
const planText = planTextVerdict(document, fullPlans);
const record = {build: expectedBuild, boot_id: currentHealth.boot_id, fixture_sha256: fixtureDigest,
  ...(document.replay_plugin_evidence ? {plugin_evidence: document.replay_plugin_evidence} : {}),
  deadline_seconds: deadlineSeconds, tabs: results, preserved_unavailable: preservedUnavailable,
  preserved_failed_launch: preservedFailedLaunches,
  plan_team_bindings: {checked: restoredPlans.size, detached: document.replay_detached_team_plans ?? [], failures: planTeams},
  restored_accounts: document.replay_restored_accounts ?? [],
  plan_text_truncations: {truncated: document.replay_truncated_plan_text ?? [], failures: planText},
  passed: results.every(row => row.ready) && preservedUnavailable.every(row => row.preserved)
    && preservedFailedLaunches.every(row => row.preserved) && !planTeams.length && !planText.length};
writeFileSync(join(root, 'replay-result.json'), JSON.stringify(record, null, 2));
for (const row of results) {
  const hostOnly = row.acp_host_only ? ` (not staged, host transcript only: ${row.acp_host_only.host_rows} system/status rows, `
    + `${row.acp_host_only.user_attachments} user attachments)` : '';
  console.log(`${row.ready ? 'PASS' : 'FAIL'} tab=${row.tab_id}: ${row.reason}${hostOnly}`);
}
for (const row of preservedUnavailable) console.log(`${row.preserved ? 'PRESERVED' : 'FAIL'} tab=${row.tab_id} [preserved-unavailable]: ${row.reason}`);
for (const row of preservedFailedLaunches) console.log(`${row.preserved ? 'PRESERVED' : 'FAIL'} tab=${row.tab_id} [preserved-failed-launch]: ${row.reason}`);
for (const failure of [...planTeams, ...planText]) console.log(`FAIL ${failure}`);
for (const row of document.replay_truncated_plan_text ?? []) {
  console.log(`TRUNCATED plan=${row.plan_id} ${formatPath(row.path)}: archived text staged at ${row.staged_bytes} of ${row.captured_bytes} bytes`);
}
for (const row of document.replay_restored_accounts ?? []) {
  console.log(`ACCOUNT tab=${row.tab_id} ${row.path}: masked ${row.masked_bytes}-byte id restored as ${row.restored}`);
}
for (const row of document.replay_detached_team_plans ?? []) {
  console.log(`DETACHED plan=${row.plan_id}: archived plan of missing Team ${row.captured_team_id} staged without team_id`);
}
if (!record.passed) process.exitCode = 1;
