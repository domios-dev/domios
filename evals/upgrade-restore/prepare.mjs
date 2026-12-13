import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {requireBackings, measurements, capturedFailedLaunch, capturedUnavailable, withPluginEvidence} from './model.mjs';
import {claudeRecord} from './claude.mjs';
import {restoreMaskedAccounts, restoreMaskedSourceRecords} from './masked.mjs';
import {detachDanglingTeamPlans, truncateArchivedPlanText} from './plans.mjs';
import {peer} from './fake-peer.mjs';
import {utilityKind} from './utility.mjs';
import {ACP_FIXTURE_PROFILE, acpSession} from './acp.mjs';
import {bindPluginChat, pluginChatBindings, pluginChatBundle} from './plugin-chat-fixture.mjs';

const [input, outputRoot, flag, evidenceFile, ...extra] = process.argv.slice(2);
if (!input || !outputRoot || (flag != null && (flag !== '--plugin-evidence' || !evidenceFile)) || extra.length) {
  throw new Error('Usage: node prepare.mjs CAPTURE OUTPUT_ROOT [--plugin-evidence CORRECTED_CAPTURE]');
}
const originalBytes = readFileSync(input);
let document = JSON.parse(originalBytes);
if ('replay_plugin_chat' in document || 'replay_plugin_evidence' in document) throw new Error('Prepare requires a fresh sanitized capture');
if (evidenceFile) {
  const evidenceBytes = readFileSync(evidenceFile);
  const evidence = JSON.parse(evidenceBytes);
  if ('replay_plugin_chat' in evidence || 'replay_plugin_evidence' in evidence) throw new Error('Use an unmodified sanitizer export as plugin evidence');
  document = withPluginEvidence(document, evidence);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  Object.assign(document.replay_plugin_evidence, {original_sha256: digest(originalBytes), companion_sha256: digest(evidenceBytes)});
}
restoreMaskedSourceRecords(document);
restoreMaskedAccounts(document);
detachDanglingTeamPlans(document);
truncateArchivedPlanText(document);
const tabs = requireBackings(document);
peer(document);
const root = resolve(outputRoot);
const shellPath = fileURLToPath(new URL('./fake-shell.mjs', import.meta.url));
const claudePath = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const shellTrace = join(root, 'shell-trace.jsonl');
const claudeTrace = join(root, 'claude-trace.jsonl');
const claudeConfig = join(root, 'claude-config');
const acpPath = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url));
const acpSessionsPath = join(root, 'acp-sessions.json');
const acpSessions = {};
document.replay_utilities = [];
document.replay_acp = [];
document.replay_plugin_chat = pluginChatBindings(tabs, document.histories);
const bindings = new Map(document.replay_plugin_chat.map(row => [row.tab_id, row]));
const bundle = pluginChatBundle(document.replay_plugin_chat, document.histories);
mkdirSync(join(root, 'bin'), {recursive: true});
mkdirSync(join(root, 'project'), {recursive: true});
mkdirSync(claudeConfig, {recursive: true});
for (const workspace of document.snapshot.workspaces) {
  workspace.cwd = join(root, 'project');
  delete workspace.provisioned_cwd;
}
for (const tab of tabs) {
  const failed = capturedFailedLaunch(document, tab);
  const kind = failed ? null : utilityKind(tab);
  if (kind) document.replay_utilities.push({tab_id: tab.tab_id, kind, captured_cwd: tab.cwd,
    captured_shell_profile: tab.shell_profile, captured_surface: tab.surface});
  tab.cwd = join(root, 'project');
  if (tab.agent_identity) delete tab.agent_identity.provisioned_cwd;
  if (tab.chatbackend_plugin_id) tab.chatbackend_session_id = tab.agent_session_id;
  const pluginBinding = bindings.get(tab.tab_id);
  if (pluginBinding) bindPluginChat(tab, pluginBinding);
  if (kind === 'pty') {
    tab.shell_profile = {id: 'upgrade-restore-fixture', name: 'Fixture', executable: process.execPath,
      args: [shellPath, shellTrace, tab.tab_id], wsl_distro: null};
  } else if (kind === 'surface') {
    tab.surface = {plugin_id: 'upgrade-restore-fixture', surface_id: 'fixture', instance_id: tab.tab_id};
  }
  // Unavailable leaves keep their captured config: they must stay frozen, and without a profile they cannot launch.
  if (!failed && tab.agent_type === 'acp' && !capturedUnavailable(document, tab)) {
    const config = tab.agent_identity.agent_runtime_config ??= {};
    document.replay_acp.push({tab_id: tab.tab_id, captured_launch_profile: config.launchProfile ?? null});
    config.launchProfile = ACP_FIXTURE_PROFILE;
    acpSessions[tab.agent_session_id] = acpSession(tab, document.histories.find(row => row.tab_id === tab.tab_id));
  }
  if (!failed && tab.agent_type === 'claude') {
    const sessionId = tab.claude_session_id ?? tab.agent_session_id;
    const project = join(claudeConfig, 'projects', tab.cwd.replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(project, {recursive: true});
    const history = document.histories.find(row => row.tab_id === tab.tab_id);
    const rows = history.shape.map((row, index) => claudeRecord(row, index, sessionId, tab.cwd));
    writeFileSync(join(project, `${sessionId}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
}
document.measurements = measurements(document.snapshot, document.histories, document.measurements);
requireBackings(document);
if (bundle) {
  const directory = join(root, bundle.id);
  mkdirSync(directory);
  for (const [name, content] of Object.entries(bundle.files)) writeFileSync(join(directory, name), content, {flag: 'wx'});
}
const fixturePath = join(root, 'desk.json');
const tracePath = join(root, 'provider-trace.jsonl');
writeFileSync(fixturePath, JSON.stringify(document, null, 2));
writeFileSync(tracePath, '');
writeFileSync(shellTrace, '');
writeFileSync(claudeTrace, '');
writeFileSync(acpSessionsPath, JSON.stringify(acpSessions));
// Stage registers this exact command as the owner profile, so no PATH lookup can reach a real ACP agent.
writeFileSync(join(root, 'acp-profile.json'), JSON.stringify({name: ACP_FIXTURE_PROFILE, binary: process.execPath,
  args: [acpPath, acpSessionsPath, tracePath]}, null, 2));
const peerPath = fileURLToPath(new URL('./fake-peer.mjs', import.meta.url));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const command = [process.execPath, peerPath, fixturePath, tracePath].map(quote).join(' ');
writeFileSync(join(root, 'bin', 'codex'), `#!/bin/sh\nexec ${command} "$@"\n`, {mode: 0o755});
const windowsValues = [process.execPath, peerPath, fixturePath, tracePath];
if (windowsValues.some(value => /[%"\r\n]/.test(value))) throw new Error('Unsafe Windows fixture launcher path');
writeFileSync(join(root, 'bin', 'codex.cmd'), `@echo off\r\n${windowsValues.map(value => `"${value}"`).join(' ')} %*\r\n`);
const claudeWindowsValues = [process.execPath, claudePath, claudeTrace];
if (claudeWindowsValues.some(value => /[%"\r\n]/.test(value))) throw new Error('Unsafe Windows fixture launcher path');
writeFileSync(join(root, 'bin', 'claude'), `#!/bin/sh\nexec ${[process.execPath, claudePath, claudeTrace].map(quote).join(' ')} "$@"\n`, {mode: 0o755});
writeFileSync(join(root, 'bin', 'claude.cmd'), `@echo off\r\n${claudeWindowsValues.map(value => `"${value}"`).join(' ')} %*\r\n`);
console.log(`Prepared ${fixturePath}; start named DEV with ${join(root, 'bin')} first in PATH and CLAUDE_CONFIG_DIR=${claudeConfig}.`);
