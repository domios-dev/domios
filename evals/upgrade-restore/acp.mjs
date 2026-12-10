import {ACP_HOST_KINDS, ACP_REPLAYED_KINDS, synthesizeMessage} from './model.mjs';

// Captured launch profiles are masked; prepare binds active ACP leaves to this stage-registered fake command.
export const ACP_FIXTURE_PROFILE = 'upgrade-restore-fixture';
const CHUNK = {user: 'user_message_chunk', assistant: 'agent_message_chunk', thinking: 'agent_thought_chunk'};

export function acpReplayMessages(shape) {
  return shape.flatMap((row, index) => ACP_REPLAYED_KINDS.has(row.kind) ? [synthesizeMessage(row, index)] : []);
}

// ACP v1 session/update for one replayed row; text rows carry the row id as messageId, tools as toolCallId.
export function acpUpdate(message) {
  if (message.type === 'tool_call') {
    return {sessionUpdate: 'tool_call', toolCallId: message.id, title: 'fixture', kind: 'other', status: 'completed',
      ...(message.toolInput ? {rawInput: message.toolInput} : {}),
      ...('toolResult' in message ? {rawOutput: message.toolResult} : {})};
  }
  return {sessionUpdate: CHUNK[message.type], messageId: message.id, content: {type: 'text', text: message.content}};
}

const unmasked = value => typeof value === 'string' && value !== '' && !/^x+$/.test(value);
const unique = values => [...new Set(values.filter(unmasked))];

// Session record served by the fake agent: captured shape plus the visible model and effort selections.
export function acpSession(tab, history) {
  const launch = tab.agent_identity?.restorable_launch ?? {};
  const effort = tab.agent_identity?.reasoning_effort ?? {};
  return {tab_id: tab.tab_id, shape: history.shape,
    models: unique([tab.agent_session_model, tab.agent_provider_resolved_model, tab.agent_requested_model,
      launch.model, launch.requested_model]),
    efforts: unique([effort.actual, launch.resolved_reasoning_effort, launch.requested_reasoning_effort,
      effort.resolved, effort.requested])};
}

export function acpConfigOptions(session, selected = {}) {
  const select = (id, name, category, values, current) => values.length ? [{id, name, category, type: 'select',
    currentValue: current ?? values[0], options: values.map(value => ({value, name: value}))}] : [];
  return [...select('model', 'Model', 'model', session.models, selected.model),
    ...select('thought_level', 'Thinking', 'thought_level', session.efforts, selected.thought_level)];
}

// Rows only the host transcript holds; the bench import stages no transcript, so ACP replay cannot carry them.
export function acpHostOnly(shape) {
  return {host_rows: shape.filter(row => ACP_HOST_KINDS.has(row.kind)).length,
    user_attachments: shape.reduce((sum, row) => sum + (row.kind === 'user' ? row.image_bytes?.length ?? 0 : 0), 0)};
}

export function acpHistoryVerdict(tab, history, messages) {
  const session = tab.agent_session_id;
  for (const message of acpReplayMessages(history.shape)) {
    const update = acpUpdate(message);
    const suffix = `:message:${update.sessionUpdate}:${message.id}`;
    const observed = messages.find(row => message.type === 'tool_call' ? row.id === message.id
      : typeof row.id === 'string' && row.id.startsWith(`${session}:turn:`) && row.id.endsWith(suffix));
    if (!observed || observed.type !== message.type || (observed.content ?? '') !== message.content) {
      return {tab_id: tab.tab_id, ready: false, reason: `restored ACP history missing or truncated at item ${message.id}`};
    }
  }
  return null;
}

export function sameCwd(left, right) {
  const normal = value => String(value ?? '').replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normal(left).toLowerCase() === normal(right).toLowerCase()
    : normal(left) === normal(right);
}

// The restored runtime must have reattached its own captured session through a still-live fake agent.
export function acpAttachVerdict(tab, actual, trace, alive) {
  const session = tab.agent_session_id;
  const attached = trace.filter(row => row.method === 'session/load' && row.ok === true
    && row.thread_id === session && row.pid && sameCwd(row.cwd, actual?.cwd));
  if (!attached.some(row => alive(row.pid))) {
    return {tab_id: tab.tab_id, ready: false, reason: 'fake ACP agent did not reattach its captured session'};
  }
  return null;
}

// Stage registers the fixture profile once: an identical existing registration is reused, any other
// registration under the fixture name is refused rather than replaced.
export function acpProfileRegistration(launchProfiles, profile) {
  const existing = launchProfiles?.[profile.name];
  if (!existing) return 'register';
  if (existing.binary === profile.binary && Array.isArray(existing.args)
    && existing.args.length === profile.args.length && existing.args.every((arg, index) => arg === profile.args[index])) {
    return 'reuse';
  }
  throw new Error(`ACP profile ${profile.name} is already registered with a different command`);
}

// Registers (or reuses) the fixture profile around the fixture import; a failed import removes only a
// profile this stage added.
export async function stageAcpProfile(profile, launchProfiles, dc, importFixture) {
  const registration = profile ? acpProfileRegistration(launchProfiles, profile) : null;
  const registered = registration === 'register'
    ? await dc('agent', 'acp', 'add', profile.name, '--binary', profile.binary, ...profile.args.flatMap(arg => ['--arg', arg]), '--json')
    : registration && {id: profile.name, reused: true};
  try {
    return {registered, imported: await importFixture()};
  } catch (error) {
    if (registration === 'register') await dc('agent', 'acp', 'remove', profile.name, '--json');
    throw error;
  }
}
