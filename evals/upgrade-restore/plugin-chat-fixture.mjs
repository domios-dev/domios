import {createHash} from 'node:crypto';
import {lstatSync, readFileSync} from 'node:fs';
import {basename, join} from 'node:path';

export const HOST_CHAT_SOURCE = 'host_chatbackend_log';
const FIXTURE = 'offline_chatbackend_v2';
export const MAX_PLUGIN_CHAT_ROWS = 8192;
export const MAX_PLUGIN_CHAT_PAYLOAD = 64 * 1024 * 1024;
export const MAX_PLUGIN_CHAT_RESPONSE = 20 * 1024 * 1024;
const POLL_BYTES = 256 * 1024;
const PAGE_BYTES = 512 * 1024;
const PAGE_ROWS = 100;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fixtureId = /^upgrade-restore-chat-[a-f0-9]{32}$/;

export function pluginChatBindings(tabs, histories) {
  const source = tabs.filter(tab => tab.chatbackend_plugin_id
    && histories.find(row => row.tab_id === tab.tab_id)?.transcript?.source === HOST_CHAT_SOURCE);
  if (!source.length) return [];
  const identities = new Set(source.map(tab => JSON.stringify([tab.chatbackend_plugin_id.toLowerCase(), tab.agent_session_id.toLowerCase()])));
  if (identities.size !== source.length) throw new Error('Offline chat source session has multiple leaf owners');
  const plugin = 'upgrade-restore-chat-' + digest(source.map(tab => [tab.tab_id, tab.agent_session_id])).slice(0, 32);
  return source.map(tab => {
    const key = digest([tab.tab_id, tab.chatbackend_plugin_id, tab.agent_session_id]);
    return {tab_id: tab.tab_id, provenance: FIXTURE, original_plugin: tab.chatbackend_plugin_id,
      original_session: tab.agent_session_id, fixture_plugin: plugin,
      staged_session: `restore-${key}`, activated_session: `active-${key}`};
  });
}

export function bindPluginChat(tab, binding) {
  tab.agent_type = tab.chatbackend_plugin_id = binding.fixture_plugin;
  tab.agent_session_id = tab.chatbackend_session_id = binding.staged_session;
  const identity = tab.agent_identity ??= {};
  const instructions = identity.restorable_launch?.identity_instructions;
  identity.restorable_launch = instructions == null ? {} : {identity_instructions: instructions};
  const prompt = identity.agent_runtime_config?.systemPrompt;
  identity.agent_runtime_config = prompt == null ? {} : {systemPrompt: prompt};
  for (const key of ['agent_runtime_state', 'agent_runtime_questions', 'agent_state', 'reported_session_binding_nonce',
    'session_binding_nonce', 'turn_resume', 'context_epochs', 'prior_session_bindings']) {
    delete identity[key];
  }
  delete tab.pending_delivery;
  delete tab.close_restore;
}

export function pluginChatMap(tabs, document) {
  const replay = document.replay_plugin_chat ?? [];
  if (!Array.isArray(replay)) throw new Error('Invalid offline chat fixture map');
  const keys = new Map(replay.map(row => [row.tab_id, row]));
  if (keys.size !== replay.length) throw new Error('Duplicate offline chat fixture binding');
  const sourceTabs = [];
  for (const tab of tabs) {
    const binding = keys.get(tab.tab_id);
    if (!binding) {
      if (fixtureId.test(tab.chatbackend_plugin_id)) throw new Error('Offline chat fixture has no provenance');
      continue;
    }
    const transcript = document.histories.find(row => row.tab_id === tab.tab_id)?.transcript;
    if (transcript?.source !== HOST_CHAT_SOURCE || transcript.status !== 'captured'
      || transcript.provider !== binding.original_plugin || transcript.session_id !== binding.original_session
      || tab.agent_type !== binding.fixture_plugin || tab.chatbackend_plugin_id !== binding.fixture_plugin
      || tab.agent_session_id !== binding.staged_session || tab.chatbackend_session_id !== binding.staged_session) {
      throw new Error(`tab=${tab.tab_id}: offline chat fixture binding changed`);
    }
    sourceTabs.push({...tab, chatbackend_plugin_id: binding.original_plugin, agent_session_id: binding.original_session});
  }
  const expected = pluginChatBindings(sourceTabs, document.histories);
  if (expected.length !== replay.length || expected.some(row => {
    const actual = keys.get(row.tab_id);
    return Object.keys(actual).length !== Object.keys(row).length
      || Object.entries(row).some(([key, value]) => actual[key] !== value);
  })) throw new Error('Offline chat fixture map differs from its capture bindings');
  return keys;
}

function fixtureRow(session, row, index) {
    const id = `${session}-message-${index}`;
    return {id, seq: index + 1, type: row.kind, content: 'x'.repeat(row.bytes), toolFlowId: `turn-${row.group}`,
      ...('result_bytes' in row ? {toolResult: 'x'.repeat(row.result_bytes)} : {}),
      ...('input_bytes' in row ? {toolInput: row.input_bytes === 1 ? 0 : 'x'.repeat(row.input_bytes - 2)} : {}),
      ...(row.image_bytes ? {attachments: row.image_bytes.map((bytes, i) => ({
        id: `${id}-image-${i}`, mimeType: 'image/png', data: 'x'.repeat(bytes),
      }))} : {}),
      ...('image_data_bytes' in row ? {imageData: 'x'.repeat(row.image_data_bytes), imageMimeType: 'image/png'} : {}),
    };
}

function rowWireBudget(row) {
  return 2048 + row.bytes * (row.kind === 'user' ? 2 : 1)
    + (row.result_bytes ?? 0) + (row.input_bytes ?? 0) + (row.image_data_bytes ?? 0)
    + (row.image_bytes ?? []).reduce((total, bytes) => total + bytes + 256, 0);
}

export function pluginChatRowFits(row) {
  return rowWireBudget(row) <= MAX_PLUGIN_CHAT_RESPONSE - 4096;
}

function pageStart(shape, end, rows, bytes, allowLargeRow) {
  let start = end;
  while (start > 0 && end - start < rows) {
    const size = rowWireBudget(shape[start - 1]);
    if (size > bytes && (!allowLargeRow || start < end)) break;
    start--;
    bytes -= size;
  }
  return start;
}

function cursorFor(session, before) {
  return `${session}:${before}`;
}

function fixtureRows(session, shape, start, end) {
  return shape.slice(start, end).map((row, index) => fixtureRow(session, row, start + index));
}

export function pluginChatBundle(bindings, histories) {
  const id = bindings[0]?.fixture_plugin;
  if (!id) return null;
  const entries = bindings.map(binding => {
    const {shape} = histories.find(row => row.tab_id === binding.tab_id);
    return [binding.tab_id, [binding.activated_session, shape]];
  });
  const manifest = {id, version: '0.0.0', hostApi: 2, hostIoJobs: true, displayName: 'Upgrade restore fixture',
    entry: 'plugin.js', capabilities: {chatBackend: {spawnable: true, historyPage: true}}};
  const script = `const fixtures = new Map(${JSON.stringify(entries)});
const opened = new Map();
const POLL_BYTES = ${POLL_BYTES};
const PAGE_BYTES = ${PAGE_BYTES};
const PAGE_ROWS = ${PAGE_ROWS};
${[rowWireBudget, pageStart, cursorFor, fixtureRow, fixtureRows].map(fn => fn.toString()).join('\n')}
module.exports = {
  openSession({tabId}) {
    const fixture = fixtures.get(tabId);
    if (!fixture || opened.has(fixture[0])) throw new Error("Unrecognized or already activated fixture tab");
    const [sessionId, shape] = fixture;
    opened.set(sessionId, {shape, tail: pageStart(shape, shape.length, 16, POLL_BYTES, false)});
    return {sessionId};
  },
  poll(sessionId, cursor) {
    const session = opened.get(sessionId);
    if (!session || ![null, "complete"].includes(cursor)) throw new Error("Unknown fixture session or cursor");
    const {shape, tail} = session;
    const messages = cursor === null ? fixtureRows(sessionId, shape, tail, shape.length) : [];
    return {messages, cursor: "complete", done: true};
  },
  historyPage(sessionId, cursor, limit) {
    const session = opened.get(sessionId);
    if (!session || !Number.isSafeInteger(limit) || limit < 1) throw new Error("Unknown fixture session or limit");
    let end = session.tail;
    if (cursor !== null) {
      const prefix = sessionId + ":";
      if (typeof cursor !== "string" || !cursor.startsWith(prefix)) throw new Error("Foreign fixture cursor");
      end = Number(cursor.slice(prefix.length));
      if (!Number.isSafeInteger(end) || end < 1 || end >= session.tail || cursor !== cursorFor(sessionId, end)) {
        throw new Error("Invalid fixture cursor");
      }
    }
    const start = pageStart(session.shape, end, Math.min(PAGE_ROWS, limit), PAGE_BYTES, true);
    return {messages: fixtureRows(sessionId, session.shape, start, end), cursor: start ? cursorFor(sessionId, start) : null};
  },
  sendMessage() { throw new Error("Offline restore fixture refuses input"); },
  closeSession(sessionId) {
    if (opened.has(sessionId)) opened.set(sessionId, null);
    return {sessionId, processExited: true};
  },
};\n`;
  return {id, files: {'plugin.json': JSON.stringify(manifest), 'plugin.js': script}};
}

export function requirePluginChatBundle(directory, bundle) {
  if (!lstatSync(directory).isDirectory()) throw new Error('Offline chat fixture directory is not local');
  for (const [name, content] of Object.entries(bundle.files)) {
    const path = join(directory, name);
    if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== content) {
      throw new Error(`Offline chat fixture ${name} differs from the prepared source`);
    }
  }
}

export async function installedPluginChat(dc, bundle) {
  const plugins = await dc('plugin', 'list', '--json');
  const installed = plugins.filter(row => row.id === bundle.id);
  if (!installed.length) return false;
  if (installed.length !== 1 || installed[0].state !== 'installed' || basename(installed[0].path ?? '') !== bundle.id) {
    throw new Error('Offline chat fixture installation has ambiguous provenance');
  }
  requirePluginChatBundle(installed[0].path, bundle);
  return true;
}

function fixtureRowsMatch(session, shape, messages, start, end) {
  const rows = fixtureRows(session, shape, start, end);
  if (messages.length !== rows.length) return false;
  return rows.every((expected, index) => {
    const actual = messages[index];
    return ['id', 'type', 'content', 'toolFlowId', 'toolResult', 'imageData'].every(key => actual[key] === expected[key])
      && JSON.stringify(actual.toolInput) === JSON.stringify(expected.toolInput)
      && (actual.attachments?.length ?? 0) === (expected.attachments?.length ?? 0)
      && (expected.attachments ?? []).every((image, i) => {
        const observed = actual.attachments[i];
        return image.id === observed.id && image.mimeType === observed.mimeType && image.data === observed.data;
      });
  });
}

export async function verifyPluginChatHistory(binding, shape, startReply, beforePage) {
  const session = binding.activated_session;
  if (!startReply || startReply.pending || startReply.transcript?.kind !== 'page') {
    throw new Error('Offline chat snapshot is not settled');
  }
  const startPage = startReply.transcript.page;
  const epoch = startPage?.epoch;
  if (typeof epoch !== 'string' || !epoch || !Array.isArray(startPage.rows)) {
    throw new Error('Offline chat returned no host transcript page');
  }
  const pages = [startPage];
  let current = startPage;
  while (current.older !== 'complete') {
    if (current.older !== 'available') {
      throw new Error(`Offline chat history ended with older=${String(current.older)}`);
    }
    const firstId = current.rows[0]?.id;
    if (typeof firstId !== 'string' || !firstId) {
      throw new Error('Offline chat history continuation is missing a leading row id');
    }
    if (pages.length > shape.length + 1) {
      throw new Error('Offline chat history pagination did not terminate');
    }
    const reply = await beforePage(epoch, firstId);
    if (reply?.transcript?.kind !== 'page') {
      throw new Error('Offline chat history continuation is missing or belongs to another page');
    }
    const page = reply.transcript.page;
    if (page?.epoch !== epoch || !Array.isArray(page.rows) || page.rows.length === 0 || page.rows[0]?.id === firstId) {
      throw new Error('Offline chat history continuation is missing or belongs to another page');
    }
    for (let index = 0; index < page.rows.length; index++) {
      const row = page.rows[index];
      if (typeof row?.id !== 'string' || typeof row.seq !== 'number'
        || (index > 0 && row.seq <= page.rows[index - 1].seq)) {
        throw new Error('Offline chat returned a different ordered own-session page');
      }
    }
    if (typeof current.rows[0]?.seq !== 'number' || page.rows.at(-1).seq >= current.rows[0].seq) {
      throw new Error('Offline chat returned a different ordered own-session page');
    }
    pages.push(page);
    current = page;
  }
  const rows = pages.reverse().flatMap(page => page.rows);
  const seen = new Set();
  let previousSeq = -Infinity;
  for (const row of rows) {
    if (typeof row?.id !== 'string' || seen.has(row.id) || typeof row.seq !== 'number' || row.seq <= previousSeq) {
      throw new Error('Offline chat returned a different ordered own-session page');
    }
    seen.add(row.id);
    previousSeq = row.seq;
  }
  if (!fixtureRowsMatch(session, shape, rows, 0, shape.length)) {
    throw new Error('Offline chat returned a different ordered own-session page');
  }
  return {history_items: shape.length, snapshot_items: startPage.rows.length, backend_pages: pages.length - 1};
}
