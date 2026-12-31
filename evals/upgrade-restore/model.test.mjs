import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {worstCases} from './fixtures.mjs';
import {leaves, validateCapture, requireBackings, verdict, failureReason, measurements, requireRestart, historyMatches,
  synthesizeHistory, fakeBinaryVerdict, withPluginEvidence} from './model.mjs';
import {peer} from './fake-peer.mjs';
import {unavailableVerdict} from './unavailable.mjs';
import {ACP_FIXTURE_PROFILE, acpAttachVerdict, acpHistoryVerdict, acpHostOnly, acpProfileRegistration, stageAcpProfile} from './acp.mjs';
import {detachDanglingTeamPlans, formatPath, planTeamVerdict, planTextVerdict, truncateArchivedPlanText} from './plans.mjs';
import {claudeExpectedHistory, claudeRecord} from './claude.mjs';
import {restoreMaskedAccounts, restoreMaskedSourceRecords} from './masked.mjs';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {HOST_CHAT_SOURCE, pluginChatBundle, pluginChatMap, verifyPluginChatHistory} from './plugin-chat-fixture.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixture = () => worstCases(root, '/isolated-fixture-project');
function ready(tab) {
  return {...tab, task_binding: tab.agent_identity?.task_binding,
    session_binding_nonce: 'nonce-current', reported_session_binding_nonce: 'nonce-current',
    agent_runtime_state: {state: 'loaded', epoch: 1, history: 'complete', historyPages: 1}};
}

test('capture verifies all leaf, prompt, identity and normalized history byte sizes', () => {
  const document = fixture();
  assert.equal(validateCapture(document).length, 6);
  assert.equal(requireBackings(document).length, 6);
});

test('capture rejects unmasked prompt content even with a matching length', () => {
  const document = fixture();
  const config = document.snapshot.workspaces[0].tabs[0].split_tree.agent_identity.agent_runtime_config;
  config.systemPrompt = 's' + config.systemPrompt.slice(1);
  assert.throws(() => validateCapture(document), /unmasked content/);
});

test('capture rejects silently truncated history', () => {
  const document = fixture();
  document.histories[2].shape.pop();
  assert.throws(() => validateCapture(document), /history_items changed/);
});

test('capture refuses v1 documents and any transcript text in the history shape', () => {
  const v1 = fixture();
  v1.format = 'upgrade-restore-v1';
  assert.throws(() => validateCapture(v1), /upgrade-restore-v2/);
  const messages = fixture();
  messages.histories[2].messages = synthesizeHistory(messages.histories[2].shape);
  assert.throws(() => validateCapture(messages), /without transcript content/);
  const text = fixture();
  text.histories[2].shape[0].content = 'private';
  assert.throws(() => validateCapture(text), /malformed history shape row 0/);
  const group = fixture();
  group.histories[2].shape[0].group = 1;
  assert.throws(() => validateCapture(group), /malformed history shape row 0/);
});

test('capture refuses history volume smaller than its shape payload', () => {
  const document = fixture();
  document.measurements[2].history_bytes = 4096;
  assert.throws(() => validateCapture(document), /history_bytes is smaller/);
});

test('prepare keeps the captured transcript volume while leaf sizes follow the rewritten desk', () => {
  const document = fixture();
  document.measurements[2].history_bytes = 50 * 1024 * 1024;
  leaves(document)[2].cwd = '/prepared/project';
  const prepared = measurements(document.snapshot, document.histories, document.measurements);
  assert.equal(prepared[2].history_bytes, 50 * 1024 * 1024);
  assert.equal(prepared[2].leaf_bytes, Buffer.byteLength(JSON.stringify(leaves(document)[2])));
  assert.equal(validateCapture({...document, measurements: prepared}).length, 6);
});

test('capture keeps unavailable transcripts explicit and replay refuses missing evidence', () => {
  const document = fixture();
  const history = document.histories[0];
  history.shape = [];
  history.transcript = {status: 'unavailable', backing_kind: 'chat_backend', provider: 'fixture-provider'};
  document.measurements = measurements(document.snapshot, document.histories);
  assert.equal(validateCapture(document).length, 6);
  assert.throws(() => requireBackings(document), /transcript unavailable \(backing=chat_backend, provider=fixture-provider\)/);
});

test('ordinary plugin chat requires exact host evidence and replays long history in bounded own-session pages', async () => {
  const document = fixture();
  const tabs = leaves(document).slice(2, 4);
  for (const [index, tab] of tabs.entries()) {
    const session = `bound-session-${index}`;
    tab.agent_type = tab.chatbackend_plugin_id = 'plugin-chat-example';
    tab.agent_session_id = session;
    tab.chatbackend_session_id = 'x'.repeat(session.length);
    const history = document.histories.find(row => row.tab_id === tab.tab_id);
    history.shape = index === 0 ? [{kind: 'user', group: 0, bytes: 3, image_bytes: [4, 0]},
      {kind: 'tool_call', group: 1, bytes: 5, input_bytes: 1, result_bytes: 0},
      {kind: 'assistant', group: 1, bytes: 7, image_data_bytes: 4},
      ...Array.from({length: 160}, (_, i) => ({kind: 'assistant', group: 1, bytes: 184 * 1024 + i}))] : [];
    history.transcript = {status: 'captured', backing_kind: 'chat_backend',
      provider: tab.agent_type, reason: null, source: HOST_CHAT_SOURCE, session_id: session};
  }
  document.measurements = measurements(document.snapshot, document.histories);
  const bad = structuredClone(document);
  const transcript = bad.histories.find(row => row.tab_id === tabs[0].tab_id).transcript;
  transcript.session_id = 'other-session';
  assert.throws(() => requireBackings(bad), /exact host chat backend transcript provenance/);
  transcript.session_id = tabs[0].agent_session_id;
  delete transcript.source;
  assert.throws(() => requireBackings(bad), /exact host chat backend transcript provenance/);
  transcript.status = 'unavailable';
  assert.throws(() => requireBackings(bad), /transcript unavailable/);
  const badTab = leaves(bad).find(tab => tab.tab_id === tabs[0].tab_id);
  badTab.agent_identity.agent_runtime_state = {state: 'degraded'};
  bad.histories.find(row => row.tab_id === badTab.tab_id).shape = [];
  delete transcript.session_id;
  bad.measurements = measurements(bad.snapshot, bad.histories,
    document.measurements.map(row => row.tab_id === badTab.tab_id ? {...row, history_bytes: 2} : row));
  for (const code of ['invalid_binding', 'unreadable', 'incomplete']) {
    transcript.failure_code = code;
    assert.throws(() => requireBackings(bad), /transcript unavailable/);
  }
  transcript.failure_code = 'missing';
  assert.equal(requireBackings(bad).length, leaves(document).length);

  const directory = mkdtempSync(join(tmpdir(), 'upgrade-restore-offline-chat-'));
  try {
    const capture = join(directory, 'capture.json');
    const old = structuredClone(document);
    for (const history of old.histories.filter(row => tabs.some(tab => tab.tab_id === row.tab_id))) {
      history.shape = [];
      history.transcript = {status: 'unavailable', backing_kind: 'chat_backend', provider: history.transcript.provider};
    }
    old.measurements = measurements(old.snapshot, old.histories);
    const wrongDesk = structuredClone(document);
    wrongDesk.snapshot.active_workspace_id = 'foreign-workspace';
    assert.throws(() => withPluginEvidence(old, wrongDesk), /desk differs/);
    const wrongBinding = structuredClone(document);
    wrongBinding.histories.find(row => row.tab_id === tabs[0].tab_id).transcript.session_id = 'foreign';
    assert.throws(() => withPluginEvidence(old, wrongBinding), /exact host chat backend transcript provenance/);
    assert.throws(() => requireBackings(old), /transcript unavailable/);
    writeFileSync(capture, JSON.stringify(old));
    const companion = join(directory, 'companion.json');
    writeFileSync(companion, JSON.stringify({...document, plans: [], live_tab_metadata: []}));
    execFileSync(process.execPath, [fileURLToPath(new URL('./prepare.mjs', import.meta.url)), capture, directory,
      '--plugin-evidence', companion]);
    assert.equal(readFileSync(capture, 'utf8'), JSON.stringify(old));
    const prepared = JSON.parse(readFileSync(join(directory, 'desk.json'), 'utf8'));
    assert.deepEqual(prepared.replay_plugin_evidence.replaced_tabs, tabs.map(tab => tab.tab_id));
    assert.equal(prepared.replay_plugin_evidence.original_sha256.length, 64);
    assert.deepEqual(prepared.plans, old.plans);
    assert.deepEqual(prepared.live_tab_metadata, old.live_tab_metadata);
    const preparedTabs = requireBackings(prepared);
    assert.equal(preparedTabs.length, leaves(document).length);
    const bindings = pluginChatMap(preparedTabs, prepared);
    const bundle = pluginChatBundle([...bindings.values()], prepared.histories);
    const module = {exports: null};
    runInNewContext(readFileSync(join(directory, bundle.id, 'plugin.js'), 'utf8'), {module});
    const plugin = module.exports;
    assert.throws(() => plugin.openSession({tabId: 'foreign-tab'}), /Unrecognized/);
    const [populated, empty] = tabs.map(tab => bindings.get(tab.tab_id));
    assert.throws(() => plugin.poll(populated.activated_session, null), /Unknown fixture session/);
    const open = binding => plugin.openSession({tabId: binding.tab_id}).sessionId;
    assert.equal(open(populated), populated.activated_session);
    assert.equal(open(empty), empty.activated_session);
    assert.throws(() => open(populated), /already activated/);
    assert.throws(() => plugin.sendMessage(), /refuses input/);
    const shape = prepared.histories.find(row => row.tab_id === populated.tab_id).shape;
    const hostFor = ({activated_session: session}) => {
      const epoch = `epoch:${session}`;
      const {messages: tail} = plugin.poll(session, null);
      assert.ok(Buffer.byteLength(JSON.stringify(tail)) < 256 * 1024);
      const olderPages = new Map();
      let beforeId = tail[0]?.id ?? null;
      let cursor = null;
      if (tail.length > 0 && tail[0].seq > 1) {
        do {
          const page = plugin.historyPage(session, cursor, 100);
          assert.ok(Buffer.byteLength(JSON.stringify(page)) < 512 * 1024);
          olderPages.set(beforeId, {
            epoch, revision: 1, rows: page.messages,
            start: page.messages[0]?.seq ?? 0, end: page.messages.at(-1)?.seq ?? 0,
            older: page.cursor ? 'available' : 'complete',
          });
          beforeId = page.messages[0]?.id ?? null;
          cursor = page.cursor;
        } while (cursor !== null);
      }
      const startReply = {
        pending: false,
        transcript: {
          kind: 'page',
          page: {
            epoch, revision: 1, rows: tail,
            start: tail[0]?.seq ?? 0, end: tail.at(-1)?.seq ?? 0,
            older: olderPages.size ? 'available' : 'complete',
          },
        },
      };
      const beforePage = (requestedEpoch, id) => {
        if (requestedEpoch !== epoch || !olderPages.has(id)) return {transcript: {kind: 'unavailable', reason: 'not_found'}};
        return {transcript: {kind: 'page', page: olderPages.get(id)}};
      };
      return {startReply, beforePage};
    };
    const populatedHost = hostFor(populated);
    const emptyHost = hostFor(empty);
    assert.deepEqual(shape, document.histories.find(row => row.tab_id === populated.tab_id).shape);
    assert.ok(shape.reduce((bytes, row) => bytes + row.bytes, 0) > 28 * 1024 * 1024);
    const proof = await verifyPluginChatHistory(populated, shape, populatedHost.startReply, populatedHost.beforePage);
    assert.deepEqual(proof, {history_items: 163, snapshot_items: 1, backend_pages: 80});
    const wrongSequence = structuredClone(populatedHost.startReply);
    wrongSequence.transcript.page.rows[0].seq = 0;
    await assert.rejects(verifyPluginChatHistory(populated, shape, wrongSequence, populatedHost.beforePage), /ordered own-session page/);
    assert.deepEqual(await verifyPluginChatHistory(empty, [], emptyHost.startReply, emptyHost.beforePage),
      {history_items: 0, snapshot_items: 0, backend_pages: 0});
    const foreignCursor = plugin.historyPage(populated.activated_session, null, 100).cursor;
    assert.throws(() => plugin.historyPage(empty.activated_session, foreignCursor, 100), /Foreign fixture cursor/);
    assert.equal(plugin.poll(populated.activated_session, 'complete').messages.length, 0);
    await assert.rejects(verifyPluginChatHistory(populated, shape, populatedHost.startReply,
      () => ({transcript: {kind: 'page', page: {epoch: populatedHost.startReply.transcript.page.epoch, revision: 1, rows: [], start: 0, end: 0, older: 'complete'}}})), /continuation/);
    await assert.rejects(verifyPluginChatHistory(populated, shape, populatedHost.startReply, (epoch, id) => {
      const reply = populatedHost.beforePage(epoch, id);
      if (reply.transcript.kind !== 'page') return reply;
      return {transcript: {kind: 'page', page: {...reply.transcript.page, rows: [...reply.transcript.page.rows].reverse()}}};
    }), /ordered own-session page/);
    await assert.rejects(verifyPluginChatHistory(populated, shape, populatedHost.startReply,
      (epoch, id) => emptyHost.beforePage(epoch, id)), /continuation/);
    prepared.replay_plugin_chat[0].original_session = 'other-session';
    assert.throws(() => requireBackings(prepared), /fixture binding changed/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a sanitized Codex chat backend replays through its isolated app-server thread', () => {
  const document = fixture();
  const tab = leaves(document)[2];
  tab.agent_session_id = '01900000-0000-7000-8000-000000000001';
  tab.chatbackend_plugin_id = 'codex';
  const history = document.histories[2];
  history.shape = [{kind: 'user', group: 0, bytes: 5}, {kind: 'assistant', group: 0, bytes: 9}];
  history.transcript = {status: 'captured', backing_kind: 'chat_backend', provider: 'codex', reason: null};
  tab.chatbackend_session_id = 'foreign';
  document.measurements = measurements(document.snapshot, document.histories);
  assert.throws(() => requireBackings(document), /chat backend session identity differs/);
  tab.chatbackend_session_id = 'x'.repeat(36);
  document.measurements = measurements(document.snapshot, document.histories);
  const directory = mkdtempSync(join(tmpdir(), 'upgrade-restore-chat-backend-'));
  try {
    const capture = join(directory, 'capture.json');
    writeFileSync(capture, JSON.stringify(document));
    execFileSync(process.execPath, [fileURLToPath(new URL('./prepare.mjs', import.meta.url)), capture, directory]);
    const prepared = JSON.parse(readFileSync(join(directory, 'desk.json'), 'utf8'));
    const restored = requireBackings(prepared)[2];
    const threadId = '01900000-0000-7000-8000-000000000001';
    assert.equal(restored.chatbackend_session_id, threadId);
    assert.equal(prepared.replay_utilities.some(row => row.tab_id === tab.tab_id), false);
    const request = peer(prepared);
    assert.deepEqual(request({method: 'thread/items/list', params: {threadId, turnId: 'turn-0'}}).data, [
      {id: 'message-0', type: 'userMessage', content: [{type: 'text', text: 'xxxxx'}]},
      {id: 'message-1', type: 'agentMessage', text: 'xxxxxxxxx'},
    ]);
    const actual = {...ready(restored), backing: {kind: 'chat_backend', plugin_id: 'codex', session_id: threadId}};
    assert.equal(verdict(restored, actual).ready, true);
    assert.equal(verdict(restored, {...actual, backing: {kind: 'pty'}}).ready, false);
    assert.equal(verdict(restored, {...actual, backing: {...actual.backing, session_id: 'foreign'}}).ready, false);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

const ACP_SESSION = '01900000-0000-7000-8000-0000000000ac';
const ACP_PARKED = '01900000-0000-7000-8000-0000000000ad';
function acpFixture() {
  const document = fixture();
  const [, parked, tab] = leaves(document);
  for (const [leaf, session] of [[tab, ACP_SESSION], [parked, ACP_PARKED]]) {
    Object.assign(leaf, {agent_type: 'acp', agent_session_id: session, chatbackend_plugin_id: 'acp',
      chatbackend_session_id: 'x'.repeat(36), agent_session_model: 'gemini-4-neon'});
  }
  tab.agent_identity.restorable_launch.requested_reasoning_effort = 'xhigh';
  tab.agent_identity.agent_runtime_config.zzzzzzzzzzzzy = 'xxxxxxxxxxx';
  parked.agent_identity.agent_runtime_state = {state: 'degraded', epoch: 5, reason: 'opaque'};
  document.histories[1].transcript = {status: 'unavailable', backing_kind: 'chat_backend', provider: 'acp', reason: 'x'};
  document.histories[2].shape = [{kind: 'user', group: 0, bytes: 5, image_bytes: [0]}, {kind: 'thinking', group: 0, bytes: 3},
    {kind: 'tool_call', group: 0, bytes: 0, input_bytes: 40, result_bytes: 4}, {kind: 'assistant', group: 0, bytes: 7},
    {kind: 'assistant', group: 0, bytes: 2}, {kind: 'system', group: 0, bytes: 0}, {kind: 'status', group: 0, bytes: 48},
    {kind: 'user', group: 0, bytes: 1}];
  document.histories[2].transcript = {status: 'captured', backing_kind: 'chat_backend', provider: 'acp', reason: null};
  document.measurements = measurements(document.snapshot, document.histories);
  return document;
}

test('ACP chat backends classify by provider, plugin, session identity and replayable history', () => {
  assert.equal(requireBackings(acpFixture()).length, 6);
  const refusals = [
    [document => { leaves(document)[2].chatbackend_plugin_id = 'codex'; }, /unsupported chat backend evidence/],
    [document => { delete leaves(document)[2].chatbackend_plugin_id; }, /unsupported chat backend evidence/],
    [document => { document.histories[2].transcript.provider = 'codex'; }, /unsupported chat backend evidence/],
    [document => { document.histories[2].transcript.backing_kind = 'pty'; }, /unsupported chat backend evidence/],
    [document => { leaves(document)[2].chatbackend_session_id = 'foreign'; }, /session identity differs/],
    [document => { leaves(document)[2].claude_session_id = ACP_SESSION; }, /agent session identity missing/],
    [document => { document.histories[2].shape[1].kind = 'custom'; }, /row 1 kind custom has no fake ACP backing/],
    [document => { document.histories[2].shape[2].bytes = 3; }, /row 2 carries content an ACP update cannot replay/],
    [document => { leaves(document)[1].agent_identity.agent_runtime_state.state = 'loaded'; }, /transcript unavailable \(backing=chat_backend, provider=acp\)/],
  ];
  for (const [change, error] of refusals) {
    const document = acpFixture();
    change(document);
    document.measurements = measurements(document.snapshot, document.histories);
    assert.throws(() => requireBackings(document), error);
  }
});

test('prepared ACP leaves reattach their captured session through the fake agent and fixture profile', () => {
  const directory = mkdtempSync(join(tmpdir(), 'upgrade-restore-acp-'));
  try {
    const capture = join(directory, 'capture.json');
    writeFileSync(capture, JSON.stringify(acpFixture()));
    execFileSync(process.execPath, [fileURLToPath(new URL('./prepare.mjs', import.meta.url)), capture, directory]);
    const prepared = JSON.parse(readFileSync(join(directory, 'desk.json'), 'utf8'));
    const [, parked, restored] = requireBackings(prepared);
    assert.equal(restored.chatbackend_session_id, ACP_SESSION);
    assert.equal(restored.agent_identity.agent_runtime_config.launchProfile, ACP_FIXTURE_PROFILE);
    assert.equal(parked.agent_identity.agent_runtime_config.launchProfile, undefined);
    assert.deepEqual(prepared.replay_acp, [{tab_id: restored.tab_id, captured_launch_profile: null}]);
    const profile = JSON.parse(readFileSync(join(directory, 'acp-profile.json'), 'utf8'));
    assert.equal(profile.name, ACP_FIXTURE_PROFILE);
    assert.equal(profile.binary, process.execPath);
    assert.equal(profile.args[0], fileURLToPath(new URL('./fake-acp.mjs', import.meta.url)));
    const sessions = JSON.parse(readFileSync(profile.args[1], 'utf8'));
    assert.deepEqual(Object.keys(sessions), [ACP_SESSION]);
    assert.deepEqual([sessions[ACP_SESSION].models, sessions[ACP_SESSION].efforts], [['gemini-4-neon'], ['xhigh']]);

    const cwd = restored.cwd;
    const requests = [
      {id: 1, method: 'session/load', params: {sessionId: ACP_SESSION, cwd, mcpServers: []}},
      {id: 2, method: 'initialize', params: {protocolVersion: 1, clientCapabilities: {}}},
      {id: 3, method: 'session/load', params: {sessionId: ACP_SESSION, cwd, mcpServers: []}},
      {id: 4, method: 'session/set_config_option', params: {sessionId: ACP_SESSION, configId: 'thought_level', value: 'low'}},
      {id: 5, method: 'session/load', params: {sessionId: ACP_PARKED, cwd, mcpServers: []}},
      {id: 6, method: 'session/new', params: {cwd, mcpServers: []}},
      {id: 7, method: 'session/prompt', params: {sessionId: ACP_SESSION, prompt: []}},
    ];
    const output = execFileSync(process.execPath, profile.args, {input: requests.map(row => JSON.stringify(row)).join('\n')});
    const frames = output.toString().trim().split('\n').map(line => JSON.parse(line));
    const replies = new Map(frames.filter(frame => frame.id != null).map(frame => [frame.id, frame]));
    assert.equal(replies.get(1).error.code, -32600);
    assert.equal(replies.get(2).result.agentCapabilities.loadSession, true);
    assert.equal(replies.get(2).result.agentCapabilities.sessionCapabilities, undefined);
    assert.deepEqual(replies.get(3).result.configOptions.map(option => [option.category, option.currentValue]),
      [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']]);
    for (const id of [4, 6, 7]) assert.ok(replies.get(id).error, `request ${id} is refused`);
    assert.equal(replies.get(5).error.code, -32002);
    const updates = frames.filter(frame => frame.method === 'session/update').map(frame => frame.params.update);
    assert.deepEqual(updates.map(update => update.sessionUpdate), ['user_message_chunk', 'agent_thought_chunk', 'tool_call',
      'agent_message_chunk', 'agent_message_chunk', 'user_message_chunk']);
    assert.equal(frames.findIndex(frame => frame.method === 'session/update') > frames.indexOf(replies.get(2)), true);
    assert.equal(frames.indexOf(replies.get(3)) > frames.findLastIndex(frame => frame.method === 'session/update'), true);
    assert.equal(Buffer.byteLength(JSON.stringify(updates[2].rawInput)), 40);
    assert.equal(updates[2].rawOutput, 'xxxx');
    const trace = readFileSync(profile.args[2], 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(trace.filter(row => row.ok && row.method === 'session/load').map(row => [row.thread_id, row.cwd]), [[ACP_SESSION, cwd]]);

    // Host rows follow the reducer's documented identities: messageId text rows and toolCallId tool rows.
    let turn = 1;
    const messages = updates.map((update, index) => {
      if (update.sessionUpdate === 'tool_call') return {id: update.toolCallId, type: 'tool_call', content: ''};
      if (update.sessionUpdate === 'user_message_chunk' && index) turn++;
      const type = {user_message_chunk: 'user', agent_thought_chunk: 'thinking', agent_message_chunk: 'assistant'}[update.sessionUpdate];
      return {id: `${ACP_SESSION}:turn:${turn}:message:${update.sessionUpdate}:${update.messageId}`, type, content: update.content.text};
    });
    const history = prepared.histories.find(row => row.tab_id === restored.tab_id);
    assert.equal(acpHistoryVerdict(restored, history, messages), null);
    assert.deepEqual(acpHostOnly(history.shape), {host_rows: 2, user_attachments: 1});
    assert.match(acpHistoryVerdict(restored, history, messages.slice(0, -1)).reason, /truncated at item message-7/);
    assert.match(acpHistoryVerdict(restored, history, messages.map(row => ({...row, content: row.content.slice(1)}))).reason,
      /at item message-0/);
    assert.match(acpHistoryVerdict(restored, history, messages.map(row => ({...row, id: row.id.replace(ACP_SESSION, 'foreign')}))).reason,
      /at item message-0/);

    const actual = {...ready(restored), backing: {kind: 'chat_backend', plugin_id: 'acp', session_id: ACP_SESSION}};
    assert.equal(verdict(restored, actual).ready, true);
    assert.equal(verdict(restored, {...actual, agent_type: 'codex'}).ready, false);
    assert.equal(verdict(restored, {...actual, backing: {...actual.backing, plugin_id: 'codex'}}).ready, false);
    assert.equal(verdict(restored, {...actual, backing: {kind: 'pty'}, pty_id: 'p'}).ready, false);
    const alive = () => true;
    assert.equal(acpAttachVerdict(restored, actual, trace, alive), null);
    assert.match(acpAttachVerdict(restored, actual, trace, () => false).reason, /did not reattach/);
    assert.match(acpAttachVerdict(restored, {...actual, cwd: '/foreign'}, trace, alive).reason, /did not reattach/);
    assert.match(acpAttachVerdict({...restored, agent_session_id: ACP_PARKED}, actual, trace, alive).reason, /did not reattach/);
    const parkedActual = {...parked, backing: {kind: 'chat_backend', plugin_id: 'acp', session_id: ACP_PARKED},
      session_binding_nonce: parked.agent_identity.session_binding_nonce,
      agent_runtime_state: structuredClone(parked.agent_identity.agent_runtime_state), frozen: true, pty_id: null};
    assert.equal(unavailableVerdict(prepared, parked, parkedActual, []).preserved, true);
    assert.match(unavailableVerdict(prepared, parked, parkedActual, trace).reason, /reached provider runtime/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

const CLAUDE_SESSION = '01900000-0000-7000-8000-0000000000c1';
function claudeFixture() {
  const document = fixture();
  const tab = leaves(document)[2];
  Object.assign(tab, {agent_type: 'claude', agent_session_id: CLAUDE_SESSION});
  document.histories[2].shape = [{kind: 'custom', group: 0, bytes: 0}, {kind: 'user', group: 0, bytes: 5},
    {kind: 'thinking', group: 0, bytes: 3}, {kind: 'tool_call', group: 0, bytes: 163, input_bytes: 2},
    {kind: 'tool_result', group: 0, bytes: 0, result_bytes: 4}, {kind: 'assistant', group: 0, bytes: 7},
    {kind: 'status', group: 0, bytes: 14}, {kind: 'system', group: 0, bytes: 9}];
  document.measurements = measurements(document.snapshot, document.histories);
  return document;
}

// Host chat rows for these records per tab_chat/mod.rs: `${uuid}-${block}` ids, `result-${tool_use_id}`
// for tool results, the Read path as tool summary, and `Task <status>` for task notifications.
function claudeProductRows(records) {
  return records.flatMap(record => {
    const id = `${record.uuid}-0`;
    if (record.type === 'ai-title') return [{id, type: 'custom', content: ''}];
    if (record.type === 'system') return [{id, type: 'system', content: record.content.trim()}];
    const content = record.message.content;
    if (record.type === 'user' && Array.isArray(content)) {
      return content.map(block => ({id: `result-${block.tool_use_id}`, type: 'tool_result', content: ''}));
    }
    if (record.type === 'user') {
      const status = content.match(/<status>(.*)<\/status>/)?.[1];
      return [status ? {id, type: 'status', content: `Task ${status}`} : {id, type: 'user', content: content.trim()}];
    }
    return content.map((block, index) => ({id: `${record.uuid}-${index}`,
      ...(block.type === 'text' ? {type: 'assistant', content: block.text.trim()}
        : block.type === 'thinking' ? {type: 'thinking', content: block.thinking}
          : {type: 'tool_call', content: block.input.file_path})}));
  });
}

test('Claude replay writes records the product restores as each captured row kind', () => {
  const document = claudeFixture();
  assert.equal(requireBackings(document).length, 6);
  const shape = document.histories[2].shape;
  const records = shape.map((row, index) => claudeRecord(row, index, CLAUDE_SESSION, '/project'));
  assert.deepEqual(records.map(record => record.type), ['ai-title', 'user', 'assistant', 'assistant', 'user', 'assistant', 'user', 'system']);
  const restored = claudeProductRows(records);
  const expected = claudeExpectedHistory(shape);
  assert.equal(restored.length, shape.length);
  assert.deepEqual(expected.map(row => [row.id, row.type, Buffer.byteLength(row.content)]),
    shape.map((row, index) => [row.kind === 'tool_result' ? `result-toolu-message-${index}` : `message-${index}-0`, row.kind, row.bytes]));
  for (const row of expected) assert.equal(historyMatches(row, restored.find(actual => actual.id === row.id)), true, row.id);
  // The previous oracle expected `message-<index>` ids and captured types from plain assistant strings; it failed every row.
  const previous = synthesizeHistory(shape);
  assert.equal(previous.filter(row => historyMatches(row, restored.find(actual => actual.id === row.id))).length, 0);
  const previousWriter = shape.map((row, index) => ({id: `message-${index}-0`, type: row.kind === 'user' ? 'user' : 'assistant',
    content: 'x'.repeat(row.bytes) || 'x'}));
  assert.equal(expected.filter(row => historyMatches(row, previousWriter.find(actual => actual.id === row.id))).length, 2);
  for (const drift of [row => ({...row, type: 'assistant'}), row => ({...row, content: `${row.content}x`}), row => ({...row, id: 'foreign'})]) {
    assert.equal(historyMatches(expected[3], restored.map(drift).find(actual => actual.id === expected[3].id)), false);
  }
});

test('Claude replay refuses captured rows no fake record restores', () => {
  for (const [index, row] of [[2, {kind: 'thinking', group: 0, bytes: 0}], [6, {kind: 'status', group: 0, bytes: 5}],
    [0, {kind: 'custom', group: 0, bytes: 4}], [4, {kind: 'tool_result', group: 0, bytes: 2, result_bytes: 1}],
    [1, {kind: 'user', group: 0, bytes: 4, image_bytes: [0]}], [5, {kind: 'tool_flow', group: 0, bytes: 3}]]) {
    const document = claudeFixture();
    document.histories[2].shape[index] = row;
    document.measurements = measurements(document.snapshot, document.histories);
    assert.throws(() => requireBackings(document), new RegExp(`Claude history row ${index} \\(${row.kind}, ${row.bytes} bytes\\) has no fake Claude backing`));
  }
  const directory = mkdtempSync(join(tmpdir(), 'upgrade-restore-claude-'));
  try {
    const capture = join(directory, 'capture.json');
    writeFileSync(capture, JSON.stringify(claudeFixture()));
    execFileSync(process.execPath, [fileURLToPath(new URL('./prepare.mjs', import.meta.url)), capture, directory]);
    const prepared = JSON.parse(readFileSync(join(directory, 'desk.json'), 'utf8'));
    const tab = leaves(prepared)[2];
    const file = join(directory, 'claude-config', 'projects', tab.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${CLAUDE_SESSION}.jsonl`);
    const written = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(written, prepared.histories[2].shape.map((row, index) => claudeRecord(row, index, CLAUDE_SESSION, tab.cwd)));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('captured unavailable state has a separate passive oracle and rejects activation or identity drift', () => {
  const document = fixture();
  const tab = leaves(document)[1];
  const state = {state: 'degraded', epoch: 3, reason: 'opaque refusal'};
  tab.agent_identity.agent_runtime_state = state;
  document.histories[1].transcript = {status: 'unavailable', backing_kind: 'chat_backend', provider: 'codex'};
  document.measurements = measurements(document.snapshot, document.histories);
  assert.equal(requireBackings(document).length, 6);
  const actual = {...tab, agent_session_id: tab.agent_session_id,
    backing: {kind: 'pty'},
    session_binding_nonce: tab.agent_identity.session_binding_nonce,
    agent_runtime_state: structuredClone(state), frozen: true, pty_id: null};
  assert.deepEqual(unavailableVerdict(document, tab, actual, []), {
    tab_id: tab.tab_id, bucket: 'preserved-unavailable', preserved: true,
    reason: 'captured unavailable state and identity preserved without activation'});
  assert.equal(verdict(tab, actual).ready, false);
  for (const changed of [{...actual, agent_session_id: 'other'}, {...actual, frozen: false},
    {...actual, agent_runtime_state: {...state, epoch: 4}}, {...actual, pty_id: 'unauthorized'},
    {...actual, session_binding_nonce: 'new-launch'}, {...actual, backing: {kind: 'surface'}}]) {
    assert.equal(unavailableVerdict(document, tab, changed, []).preserved, false);
  }
  assert.equal(unavailableVerdict(document, tab, actual, [{thread_id: tab.agent_session_id}]).preserved, false);
});

test('capture refuses missing plan backing for a legacy plan/task-only Worker', () => {
  const document = fixture();
  document.plans = [];
  assert.throws(() => requireBackings(document), /fixture-legacy-worker.*binding incomplete/);
});

test('capture refuses a retired execution attempt', () => {
  const document = fixture();
  document.plans[0].tasks[0].execution_attempts[0].retired_at = 3;
  assert.throws(() => requireBackings(document), /fixture-legacy-worker.*0 matching live attempts/);
});

test('a finished Worker keeps its exact closed own attempt; missing or ambiguous attempts still refuse', () => {
  const finished = () => {
    const document = fixture();
    const tab = leaves(document)[3];
    const task = document.plans[0].tasks[0];
    tab.agent_identity.task_binding.attempt_id = task.execution_attempts[0].id;
    task.status = 'done';
    task.execution_attempts[0].closed_at = 3;
    document.measurements = measurements(document.snapshot, document.histories);
    return {document, tab, task};
  };
  const {document, tab} = finished();
  assert.equal(requireBackings(document).length, 6);
  const actual = ready(tab);
  assert.equal(verdict(tab, actual).ready, true);
  assert.match(verdict(tab, {...actual, task_binding: {...actual.task_binding, attempt_id: 'other'}}).reason, /attempt binding changed/);
  assert.match(verdict(tab, {...actual, task_binding: undefined}).reason, /binding incomplete/);
  const missing = finished();
  missing.tab.agent_identity.task_binding.attempt_id = 'attempt_absent';
  missing.document.measurements = measurements(missing.document.snapshot, missing.document.histories);
  assert.throws(() => requireBackings(missing.document), /fixture-legacy-worker.*0 matching live attempts/);
  const ambiguous = finished();
  delete ambiguous.tab.agent_identity.task_binding.attempt_id;
  ambiguous.task.execution_attempts.push({...ambiguous.task.execution_attempts[0], id: 'other'});
  ambiguous.document.measurements = measurements(ambiguous.document.snapshot, ambiguous.document.histories);
  assert.throws(() => requireBackings(ambiguous.document), /fixture-legacy-worker.*0 matching live attempts/);
  const unfinished = finished();
  unfinished.task.status = 'in_progress';
  assert.throws(() => requireBackings(unfinished.document), /fixture-legacy-worker.*0 matching live attempts/);
});

test('capture refuses ambiguous live execution attempts', () => {
  const document = fixture();
  document.plans[0].tasks[0].execution_attempts.push({...document.plans[0].tasks[0].execution_attempts[0], id: 'other'});
  assert.throws(() => requireBackings(document), /2 matching live attempts/);
});

test('capture fails closed for a hidden tab absent from persisted replay backing', () => {
  const document = fixture();
  document.live_tab_metadata.push({tab_id: 'missing-hidden', hidden: true, show_in_tabbar: false});
  assert.throws(() => requireBackings(document), /missing-hidden.*no persisted replay backing/);
});

test('fixture duplicates full manual-size identity and prompt above the desk leaf bound', () => {
  const document = fixture();
  for (const id of ['fixture-orchestrator', 'fixture-general']) {
    const measure = document.measurements.find(row => row.tab_id === id);
    assert.ok(measure.prompt_bytes >= 48 * 1024);
    assert.ok(measure.identity_bytes >= 48 * 1024);
    assert.ok(measure.leaf_bytes > 64 * 1024);
  }
});

test('fake app-server sends real Codex page shapes and more than 1 MiB of history', () => {
  const document = fixture();
  const respond = peer(document);
  const threadId = 'thread-fixture-long-history';
  const turns = respond({method: 'thread/turns/list', params: {threadId}});
  const first = respond({method: 'thread/items/list', params: {threadId, turnId: turns.data[0].id, limit: 100}});
  assert.equal(first.data[0].type, 'agentMessage');
  assert.ok(Buffer.byteLength(JSON.stringify(first)) > 256 * 1024);
  let cursor;
  let bytes = 0;
  let count = 0;
  do {
    const page = respond({method: 'thread/items/list', params: {threadId, turnId: turns.data[0].id, cursor}});
    bytes += page.data.reduce((sum, row) => sum + Buffer.byteLength(row.text ?? row.content?.find(part => part.type === 'text')?.text ?? ''), 0);
    count += page.data.length;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(count, 320);
  assert.ok(bytes > 1024 * 1024);
  const last = respond({method: 'thread/items/list', params: {threadId, turnId: turns.data[0].id, cursor: '300'}});
  assert.equal(last.data.at(-1).content[1].type, 'image');
  assert.equal(document.measurements[2].image_bytes, 16384);
  assert.deepEqual(respond({method: 'thread/items/list', params: {threadId, turnId: turns.data[0].id, cursor: '300'}}), last);
  assert.equal(last.data.at(-1).id, synthesizeHistory(document.histories[2].shape).at(-1).id);
  assert.ok(Buffer.byteLength(JSON.stringify(document.histories)) < 32 * 1024);
});

test('fake app-server groups synthesized items by captured tool-flow group and keeps tool payload sizes', () => {
  const document = fixture();
  document.histories[2].shape = [{kind: 'assistant', group: 0, bytes: 3},
    {kind: 'tool_call', group: 1, bytes: 2, result_bytes: 5, input_bytes: 40}, {kind: 'assistant', group: 0, bytes: 1}];
  document.measurements = measurements(document.snapshot, document.histories);
  assert.equal(validateCapture(document).length, 6);
  const respond = peer(document);
  const threadId = 'thread-fixture-long-history';
  const turns = respond({method: 'thread/turns/list', params: {threadId}}).data;
  assert.deepEqual(turns.map(turn => turn.id), ['turn-0', 'turn-1']);
  const first = respond({method: 'thread/items/list', params: {threadId, turnId: 'turn-0'}}).data;
  assert.deepEqual(first.map(item => item.id), ['message-0', 'message-2']);
  const [call] = respond({method: 'thread/items/list', params: {threadId, turnId: 'turn-1'}}).data;
  assert.equal(call.result, 'xxxxx');
  assert.equal(Buffer.byteLength(JSON.stringify(call.arguments)), 40);
});

test('fake app-server refuses unknown threads and unsupported mutations', () => {
  const respond = peer(fixture());
  assert.throws(() => respond({method: 'thread/resume', params: {threadId: 'foreign'}}), /no thread/);
  assert.throws(() => respond({method: 'turn/start', params: {threadId: 'thread-fixture-general'}}), /Unsupported/);
});

test('restored image history requires the exact bounded marker and retained attachment', () => {
  const expected = synthesizeHistory(fixture().histories[2].shape).at(-1);
  const actual = {id: 'message-319', type: 'user',
    content: 'x'.repeat(4096) + '\n[image omitted: 16406 bytes]',
    attachments: [{id: 'message-319-image-1', mimeType: 'image/png'}]};
  assert.equal(historyMatches(expected, actual), true);
  assert.equal(historyMatches(expected, {...actual, content: actual.content.replace('16406', '16384')}), false);
  assert.equal(historyMatches(expected, {...actual, attachments: []}), false);
  assert.equal(historyMatches(expected, {...actual, attachments: [{id: 'foreign', mimeType: 'image/png'}]}), false);
  const plain = {id: 'text', type: 'assistant', content: 'xx'};
  assert.equal(historyMatches(plain, {...plain}), true);
  assert.equal(historyMatches(plain, {...plain, content: 'xy'}), false);
});

test('oracle names SizeLimit without converting it to a timeout', () => {
  const tab = leaves(fixture())[2];
  const actual = ready(tab);
  actual.agent_runtime_state = {state: 'degraded', epoch: 1, reason: 'SizeLimit: plugin state exceeds 262144 bytes'};
  assert.deepEqual(verdict(tab, actual), {tab_id: tab.tab_id, ready: false, reason: actual.agent_runtime_state.reason});
});

test('oracle rejects ready-looking legacy Workers with missing attempt identity', () => {
  const tab = leaves(fixture())[3];
  assert.match(verdict(tab, ready(tab)).reason, /binding incomplete/);
  const actual = ready(tab);
  actual.task_binding = {...actual.task_binding, attempt_id: 'attempt_fixture-legacy-worker'};
  assert.equal(verdict(tab, actual).ready, true);
});

test('oracle rejects session drift and unconfirmed runtime nonce', () => {
  const tab = leaves(fixture())[2];
  assert.match(verdict(tab, {...ready(tab), agent_session_id: 'foreign'}).reason, /session binding changed/);
  assert.match(verdict(tab, {...ready(tab), reported_session_binding_nonce: 'foreign'}).reason, /nonce unconfirmed/);
});

test('oracle names a missing tab and rejects saved unloaded state', () => {
  const tab = leaves(fixture())[2];
  assert.equal(verdict(tab, null).reason, 'tab missing after restore');
  assert.equal(verdict(tab, {...ready(tab), agent_runtime_state: {state: 'loaded', epoch: 0}}).ready, false);
});

test('structured CLI failure preserves exact runtime reason from stdout', () => {
  assert.equal(failureReason({stdout: JSON.stringify({ok: false, error: {message: 'SizeLimit: state'}}), stderr: ''}), 'SizeLimit: state');
  assert.equal(failureReason({killed: true}), 'bounded replay deadline elapsed');
});

test('tab presence alone cannot pass shell or surface readiness', () => {
  const tab = {...leaves(fixture())[2], agent_type: null};
  assert.equal(verdict(tab, ready(tab)).ready, false);
});

test('utility replay refuses a provider history disguised as a shell', () => {
  const document = fixture();
  document.snapshot.workspaces[0].tabs[2].split_tree.agent_type = null;
  document.measurements = measurements(document.snapshot, document.histories);
  assert.equal(validateCapture(document).length, 6);
  assert.throws(() => requireBackings(document), /fixture-long-history.*unsupported utility backing evidence/);
});

test('readiness requires an actual daemon restart and the exact staged fixture', () => {
  const stage = {boot_id: 'before', fixture_sha256: 'fixture'};
  assert.throws(() => requireRestart(stage, 'before', 'fixture'), /has not restarted/);
  assert.throws(() => requireRestart({}, 'after', 'fixture'), /has not restarted/);
  assert.throws(() => requireRestart(stage, 'after', 'different'), /differs from the staged/);
  assert.doesNotThrow(() => requireRestart(stage, 'after', 'fixture'));
});

test('fake provider binaries resolve through the runtime command or the PTY CLI identity of the real daemon shapes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'upgrade-restore-bin-'));
  try {
    const bin = join(directory, 'bin');
    const real = join(directory, 'real');
    mkdirSync(bin);
    mkdirSync(real);
    for (const name of ['claude.cmd', 'codex.cmd']) {
      writeFileSync(join(bin, name), '');
      writeFileSync(join(real, name), '');
    }
    // Identity fields of the 51648720d3 daemon's /api/agents/providers rows.
    const claude = resolved => ({id: 'claude', cli_binary: 'claude', cli_status: {binary: 'claude', resolved_path: resolved}});
    const codex = resolved => ({id: 'codex', agent_runtime: {runtime: 'stdio-jsonrpc', command: {binary: 'codex', args: ['app-server']}},
      cli_binary: 'codex', cli_status: {binary: 'codex', resolved_path: resolved}});
    assert.equal(fakeBinaryVerdict(claude(join(bin, 'claude.cmd')), 'claude', join(bin, 'claude.cmd'), realpathSync), null);
    assert.equal(fakeBinaryVerdict(codex(join(bin, 'codex.cmd')), 'codex', join(bin, 'codex.cmd'), realpathSync), null);
    const refusals = [
      [claude(join(real, 'claude.cmd')), 'claude', /resolved CLI binary/],
      [claude(null), 'claude', /resolved CLI binary/],
      [{...claude(join(bin, 'claude.cmd')), cli_binary: 'claude-real'}, 'claude', /resolved CLI binary/],
      [{...claude(join(bin, 'claude.cmd')), cli_status: {binary: 'other', resolved_path: join(bin, 'claude.cmd')}}, 'claude', /resolved CLI binary/],
      [codex(join(real, 'codex.cmd')), 'codex', /resolved runtime binary/],
      [{...codex(join(bin, 'codex.cmd')), agent_runtime: {command: {binary: 'node', args: []}}}, 'codex', /resolved runtime binary/],
      [{...codex(join(bin, 'codex.cmd')), agent_runtime: {}}, 'codex', /resolved runtime binary/],
      [undefined, 'claude', /resolved CLI binary/],
    ];
    for (const [provider, id, message] of refusals) {
      assert.match(fakeBinaryVerdict(provider, id, join(bin, `${id}.cmd`), realpathSync) ?? '', message);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('masked SourceRecord tags restore by length and fields; other masked snapshot values must be text or opaque', () => {
  const visit = end_at => ({id: 'xxxx', tab_id: 'xxxxxxxx', account_id: null, account_namespace: null, launch_profile: null,
    model: 'xxxxx', session_name: null, last_used_ms: 1111, start_after: null, end_at, end_offset: null,
    start_digest: null, end_digest: null, source_identity: 'xxxxxxx'});
  const withVisit = end_at => {
    const document = fixture();
    leaves(document)[0].agent_identity.context_epochs = [{provider: 'codex', cwd: 'xxxx', session_id: 'xxxx', visit: visit(end_at)}];
    return remeasured(document);
  };
  const record = document => leaves(document)[0].agent_identity.context_epochs[0].visit.end_at;
  // The real 1.24.1 capture: a structured end_at whose tag and fields were all masked.
  const structured = withVisit({kind: 'xxxxxxxxxx', thread_id: 'xxxxxxxxxxxx', item_id: 'xxxxxxxx'});
  assert.throws(() => requireBackings(structured), /visit\.end_at\.kind: SourceRecord tag "xxxxxxxxxx" is not a restorable variant/);
  assert.equal(restoreMaskedSourceRecords(structured), 1);
  assert.deepEqual(record(structured), {kind: 'structured', thread_id: 'xxxxxxxxxxxx', item_id: 'xxxxxxxx'});
  assert.equal(requireBackings(structured).length, 6);
  const jsonl = withVisit({kind: 'xxxxx', incarnation: 'xxx', record_start: 1111, record_row: 11});
  assert.equal(restoreMaskedSourceRecords(jsonl), 1);
  assert.equal(record(jsonl).kind, 'jsonl');
  assert.equal(restoreMaskedSourceRecords(withVisit({kind: 'structured', thread_id: 'xxxx', item_id: 'xxxx'})), 0);
  for (const end_at of [{kind: 'xxxxxxx', thread_id: 'xxxx', item_id: 'xxxx'},
    {kind: 'xxxxxxxxxx', record_start: 1, record_row: 1}, {kind: 'xxxxx', thread_id: 'xxxx', item_id: 'xxxx'},
    {kind: 'xxxxxxxxxx', thread_id: 'xxxx', item_id: 'xxxx', record_start: 1}]) {
    assert.throws(() => restoreMaskedSourceRecords(withVisit(end_at)), /masked SourceRecord tag of \d+ bytes matches no variant/);
  }
  assert.throws(() => requireBackings(withVisit({kind: 'other', thread_id: 'xxxx', item_id: 'xxxx'})), /not a restorable variant/);

  // String fields and opaque runtime JSON accept same-length fillers; a masked typed field refuses.
  const text = fixture();
  Object.assign(leaves(text)[0].agent_identity, {lifecycle_operation_id: 'xxxxxxxx', role_label: 'xxxx',
    agent_runtime_state: {state: 'loaded', zzzzz: {zzzz: 'xxxxxxx'}},
    prior_session_bindings: [{session_id: 'xxxx', nonce: 'xxxxxxxx'}]});
  assert.equal(requireBackings(remeasured(text)).length, 6);
  for (const [field, value] of [['boot_stage', 'xxxxxxx'], ['agent_state', 'xxxx']]) {
    const typed = fixture();
    leaves(typed)[0].agent_identity[field] = value;
    assert.throws(() => requireBackings(remeasured(typed)), new RegExp(`snapshot leaf\\.agent_identity\\.${field}: masked value lands in a non-text field`));
  }
  const purpose = fixture();
  leaves(purpose)[0].purpose = 'xxxxx';
  assert.throws(() => requireBackings(remeasured(purpose)), /snapshot leaf\.purpose: masked value lands in a non-text field/);
});

function remeasured(document) {
  document.measurements = measurements(document.snapshot, document.histories);
  return document;
}

test('an archived plan of a missing Team is staged without its team_id and verify expects exactly that', () => {
  const withDangling = (patch = {}) => {
    const document = fixture();
    const live = document.plans[0];
    document.plans.push({...structuredClone(live), id: 'plan_dangling', team_id: 'team_gone', status: 'archived',
      tasks: live.tasks.map(task => ({...structuredClone(task), status: 'done',
        execution_attempts: task.execution_attempts.map(attempt => ({...attempt, closed_at: attempt.closed_at ?? 1}))})),
      ...patch});
    return document;
  };
  const document = withDangling();
  assert.throws(() => requireBackings(document), /plan=plan_dangling: Team team_gone is missing; prepare records no detach for it/);
  assert.deepEqual(detachDanglingTeamPlans(document), [{plan_id: 'plan_dangling', captured_team_id: 'team_gone'}]);
  assert.equal(document.plans[1].team_id, null);
  assert.equal(document.plans[0].team_id, 'team_fixture');
  assert.equal(requireBackings(document).length, 6);
  const tampered = structuredClone(document);
  tampered.plans[1].status = 'active';
  assert.throws(() => requireBackings(tampered), /plan=plan_dangling: recorded Team detach no longer matches the prepared plan/);

  for (const [patch, reason] of [[{status: 'active'}, /is active, not archived/],
    [{orphaned: {team_id: 'team_gone'}}, /already records a closed or orphaning Team/],
    [{closed_team_id: 'team_gone'}, /already records a closed or orphaning Team/]]) {
    assert.throws(() => detachDanglingTeamPlans(withDangling(patch)), reason);
  }
  const live = withDangling();
  live.plans[1].tasks[0].execution_attempts[0].closed_at = null;
  live.plans[1].tasks[0].execution_attempts[0].retired_at = null;
  assert.throws(() => detachDanglingTeamPlans(live), /still has a live execution attempt/);
  const boundDocument = withDangling();
  const boundTab = leaves(boundDocument).find(tab => tab.agent_identity?.task_binding);
  boundTab.agent_identity.task_binding.plan_id = 'plan_dangling';
  assert.throws(() => detachDanglingTeamPlans(boundDocument), /is bound by a restored tab/);

  const restored = new Map([['plan_fixture', {id: 'plan_fixture', team_id: 'team_fixture', status: 'active'}],
    ['plan_dangling', {id: 'plan_dangling', status: 'archived'}]]);
  assert.deepEqual(planTeamVerdict(document, restored), []);
  const drift = (id, patch) => new Map([...restored, [id, {...restored.get(id), ...patch}]]);
  assert.match(planTeamVerdict(document, drift('plan_dangling', {team_id: 'team_gone'}))[0], /Team team_gone restored, expected none \(recorded detach\)/);
  assert.match(planTeamVerdict(document, drift('plan_fixture', {team_id: null}))[0], /plan=plan_fixture: Team none restored, expected team_fixture/);
  assert.match(planTeamVerdict(document, drift('plan_dangling', {status: 'active'}))[0], /status active restored, expected archived/);
  assert.match(planTeamVerdict(document, new Map([...restored].filter(([id]) => id !== 'plan_dangling')))[0], /plan=plan_dangling: not restored/);
});

test('stage reuses an identical fixture ACP profile, refuses a different one and removes only the profile it added', async () => {
  const profile = {name: ACP_FIXTURE_PROFILE, binary: '/node', args: ['/fake-acp.mjs', '/sessions.json', '/trace.jsonl']};
  assert.equal(acpProfileRegistration({}, profile), 'register');
  assert.equal(acpProfileRegistration({[ACP_FIXTURE_PROFILE]: {binary: '/node', args: [...profile.args], icon: 'x'}}, profile), 'reuse');
  for (const existing of [{binary: '/other', args: profile.args}, {binary: '/node', args: profile.args.slice(1)},
    {binary: '/node', args: [...profile.args.slice(0, 2), '/other.jsonl']}]) {
    assert.throws(() => acpProfileRegistration({[ACP_FIXTURE_PROFILE]: existing}, profile), /already registered with a different command/);
  }
  const run = async (launchProfiles, importFixture) => {
    const calls = [];
    const dc = async (...args) => (calls.push(args.slice(0, 3).join(' ')), {id: profile.name});
    try {
      return {calls, result: await stageAcpProfile(profile, launchProfiles, dc, importFixture)};
    } catch (error) {
      return {calls, error: error.message};
    }
  };
  const imported = async () => ({imported_tabs: 6});
  const refused = async () => { throw new Error('import refused'); };
  const added = await run({}, imported);
  assert.deepEqual([added.calls, added.result.registered, added.result.imported], [['agent acp add'], {id: profile.name}, {imported_tabs: 6}]);
  const reused = await run({[ACP_FIXTURE_PROFILE]: {binary: '/node', args: profile.args}}, imported);
  assert.deepEqual([reused.calls, reused.result.registered], [[], {id: profile.name, reused: true}]);
  assert.deepEqual(await run({}, refused), {calls: ['agent acp add', 'agent acp remove'], error: 'import refused'});
  assert.deepEqual(await run({[ACP_FIXTURE_PROFILE]: {binary: '/node', args: profile.args}}, refused), {calls: [], error: 'import refused'});
  let importedDifferent = false;
  const different = await run({[ACP_FIXTURE_PROFILE]: {binary: '/other', args: profile.args}}, async () => { importedDifferent = true; });
  assert.deepEqual([different.calls, importedDifferent], [[], false]);
  assert.match(different.error, /already registered with a different command/);
  assert.deepEqual((await stageAcpProfile(null, {}, async () => assert.fail('no profile, no CLI call'), imported)).registered, null);
});

test('over-bound archived plan text is staged at the bound and verify expects exactly that cut', () => {
  const BOUND = 256 * 1024;
  const withText = (status, patch) => {
    const document = fixture();
    const plan = {...structuredClone(document.plans[0]), id: 'plan_long', team_id: null, status};
    plan.tasks = plan.tasks.map(task => ({...task, execution_attempts: task.execution_attempts.map(attempt => ({...attempt, closed_at: 1}))}));
    patch(plan);
    document.plans.push(plan);
    return document;
  };
  const longText = plan => {
    plan.tasks[0].interruption = {checkpoint: {diff_artifact: 'x'.repeat(BOUND + 5)}};
    plan.tasks[1].milestones = [{id: 'ms_long', kind: 'note', text: '□'.repeat(90000), ts: 1}];
  };
  const document = withText('archived', longText);
  assert.throws(() => requireBackings(document), /plan=plan_long \(archived\): tasks\{.+\}\.interruption\.checkpoint\.diff_artifact: plan text exceeds 262144 UTF-8 bytes/);
  const cuts = truncateArchivedPlanText(document);
  const task = id => document.plans[1].tasks.find(row => row.id === id);
  assert.deepEqual(cuts.map(cut => [formatPath(cut.path), cut.captured_bytes, cut.staged_bytes]), [
    [`tasks{${document.plans[1].tasks[0].id}}.interruption.checkpoint.diff_artifact`, BOUND + 5, BOUND],
    [`tasks{${document.plans[1].tasks[1].id}}.milestones{ms_long}.text`, 270000, BOUND - 1],
  ]);
  assert.equal(task(document.plans[1].tasks[1].id).milestones[0].text, '□'.repeat(87381));
  assert.equal(requireBackings(document).length, 6);
  const tampered = structuredClone(document);
  tampered.replay_truncated_plan_text[0].staged_bytes = BOUND - 1;
  assert.throws(() => requireBackings(tampered), /recorded text truncation no longer matches/);

  assert.throws(() => truncateArchivedPlanText(withText('active', longText)),
    /plan=plan_long: active plan holds text over 262144 bytes at tasks\{.+\}\.interruption\.checkpoint\.diff_artifact/);
  const body = withText('archived', plan => { plan.tasks[0].body = 'x'.repeat(BOUND + 1); });
  assert.throws(() => truncateArchivedPlanText(body), /plan=plan_long \(archived\): tasks\{.+\}\.body: text exceeds 262144 UTF-8 bytes/);
  assert.deepEqual(truncateArchivedPlanText(fixture()), []);

  const restored = new Map([['plan_long', structuredClone(document.plans[1])]]);
  assert.deepEqual(planTextVerdict(document, restored), []);
  const full = structuredClone(document.plans[1]);
  full.tasks[0].interruption.checkpoint.diff_artifact += 'xxxxx';
  assert.match(planTextVerdict(document, new Map([['plan_long', full]]))[0],
    /diff_artifact restored as 262149 bytes, expected the 262144-byte staged cut of 262149 bytes/);
  const dropped = structuredClone(document.plans[1]);
  dropped.tasks[1].milestones = [];
  assert.match(planTextVerdict(document, new Map([['plan_long', dropped]]))[0], /milestones\{ms_long\}\.text restored as missing/);
  assert.deepEqual(planTextVerdict(document, new Map()), ['plan=plan_long: not restored', 'plan=plan_long: not restored']);
});

test('a masked harness account id restores only as the implicit account and is recorded', () => {
  const withAccount = (launch, visit = null) => {
    const document = fixture();
    const identity = leaves(document)[0].agent_identity;
    identity.restorable_launch = {...identity.restorable_launch, captured: true, ...launch};
    if (visit) identity.context_epochs = [{provider: 'codex', cwd: 'xxxx', session_id: 'xxxx', visit: {id: 'xxxx', tab_id: 'xxxxxxxx',
      launch_profile: null, model: null, session_name: null, last_used_ms: 1, start_after: null, end_at: null, end_offset: null,
      start_digest: null, end_digest: null, source_identity: null, ...visit}}];
    return remeasured(document);
  };
  // The real 1.24.1 capture: restorable_launch.account_id "default" masked to seven bytes.
  const document = withAccount({account_id: 'xxxxxxx'}, {account_id: 'xxxxxxx', account_namespace: null});
  assert.throws(() => requireBackings(document), /restorable_launch\.account_id: masked value lands in a non-text field/);
  const restored = restoreMaskedAccounts(document);
  assert.deepEqual(restored.map(row => [row.path, row.masked_bytes, row.restored]), [
    ['leaf.agent_identity.restorable_launch.account_id', 7, 'default'],
    ['leaf.agent_identity.context_epochs.visit.account_id', 7, 'default'],
  ]);
  assert.ok(restored.every(row => typeof row.tab_id === 'string' && row.tab_id.length));
  assert.deepEqual(document.replay_restored_accounts, restored);
  const identity = leaves(document)[0].agent_identity;
  assert.equal(identity.restorable_launch.account_id, 'default');
  assert.equal(identity.context_epochs[0].visit.account_id, 'default');
  assert.equal(requireBackings(document).length, 6);
  assert.deepEqual(restoreMaskedAccounts(withAccount({account_id: 'default'})), []);
  assert.throws(() => restoreMaskedAccounts(withAccount({account_id: 'x'.repeat(36)})),
    /restorable_launch\.account_id: masked 36-byte harness account reference names an isolated account/);
  assert.throws(() => restoreMaskedAccounts(withAccount({account_id: 'xxxxxxx', account_namespace: 'xxxxxxxx'})),
    /restorable_launch\.account_namespace: masked 8-byte harness account reference/);
  assert.throws(() => requireBackings(withAccount({account_namespace: 'xxxxxxxx'})), /account_namespace: masked value lands in a non-text field/);
});
