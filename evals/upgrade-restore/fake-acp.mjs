import {appendFileSync, readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {acpConfigOptions, acpReplayMessages, acpUpdate} from './acp.mjs';

function refusal(code, message) {
  return Object.assign(new Error(message), {code});
}

// ACP v1 agent restricted to restore: initialize, session/load replay and declared option selection.
export function fakeAcp(sessions, write) {
  const selections = new Map();
  let initialized = false;
  return request => {
    const params = request.params ?? {};
    if (request.method === 'initialize') {
      if (params.protocolVersion !== 1) throw refusal(-32602, 'Fixture speaks ACP protocolVersion 1 only');
      initialized = true;
      return {protocolVersion: 1, agentCapabilities: {loadSession: true, promptCapabilities: {}}, authMethods: [],
        agentInfo: {name: 'upgrade-restore-fixture', title: 'Upgrade restore fixture', version: '0.0.0'}};
    }
    if (!initialized) throw refusal(-32600, 'Fixture requires initialize first');
    const session = sessions[params.sessionId];
    switch (request.method) {
      case 'session/load': {
        if (!session) throw refusal(-32002, `Fixture has no session ${params.sessionId}`);
        for (const message of acpReplayMessages(session.shape)) {
          write({jsonrpc: '2.0', method: 'session/update', params: {sessionId: params.sessionId, update: acpUpdate(message)}});
        }
        return {configOptions: acpConfigOptions(session, selections.get(params.sessionId))};
      }
      case 'session/set_config_option': {
        const options = session ? acpConfigOptions(session, selections.get(params.sessionId)) : [];
        const option = options.find(entry => entry.id === params.configId);
        if (!option?.options.some(entry => entry.value === params.value)) {
          throw refusal(-32602, 'Fixture did not offer that configuration value');
        }
        selections.set(params.sessionId, {...selections.get(params.sessionId), [option.id]: params.value});
        return {configOptions: acpConfigOptions(session, selections.get(params.sessionId))};
      }
      default: throw refusal(-32601, `Fixture supports restore only, not ${request.method}`);
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [sessionsPath, tracePath] = process.argv.slice(2);
  if (!sessionsPath || !tracePath) throw new Error('Usage: fake-acp.mjs SESSIONS_JSON TRACE_JSONL');
  const write = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  const respond = fakeAcp(JSON.parse(readFileSync(sessionsPath, 'utf8')), write);
  for await (const line of createInterface({input: process.stdin, terminal: false})) {
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (request.id == null || !request.method) continue;
    let response;
    try { response = {jsonrpc: '2.0', id: request.id, result: respond(request)}; }
    catch (error) { response = {jsonrpc: '2.0', id: request.id, error: {code: error.code ?? -32603, message: error.message}}; }
    appendFileSync(tracePath, JSON.stringify({provider: 'acp', method: request.method, thread_id: request.params?.sessionId,
      cwd: request.params?.cwd, pid: process.pid, ok: !response.error}) + '\n');
    write(response);
  }
}
