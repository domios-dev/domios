// Implemented from the WAM API interface. The offline subset has one isolated
// processor, so event connections to other processors are explicitly refused.

class StudioWamGroup {
  #members = new Map();
  constructor(id, key) { this.groupId = id; this.key = key; }
  validate(key) { return this.key === key; }
  addWam(wam) {
    if (this.#members.has(wam.instanceId)) throw Error('Duplicate WAM instance.');
    this.#members.set(wam.instanceId, wam);
  }
  removeWam(wam) { this.#members.delete(wam.instanceId); }
  member(id) { return this.#members.get(id); }
  connectEvents() { throw Error('WAM event routing is outside the single-processor subset.'); }
  disconnectEvents() {}
  emitEvents() {}
}
class StudioWamEnvironment {
  #groups = new Map();
  #scopes = new Map();
  apiVersion = '2.0.0';
  getModuleScope(id) {
    let scope = this.#scopes.get(id);
    if (!scope) { scope = {}; this.#scopes.set(id, scope); }
    return scope;
  }
  getGroup(id, key) {
    const group = this.#groups.get(id);
    if (!group || !group.validate(key)) throw Error('Invalid WAM group.');
    return group;
  }
  addGroup(group) { if (!this.#groups.has(group.groupId)) this.#groups.set(group.groupId, group); }
  removeGroup(group) { this.#groups.delete(group.groupId); }
  addWam(wam) {
    const group = this.#groups.get(wam.groupId);
    if (!group) throw Error('Unknown WAM group.');
    group.addWam(wam);
  }
  removeWam(wam) { this.#groups.get(wam.groupId)?.removeWam(wam); }
  connectEvents(id, ...args) { this.#groups.get(id).connectEvents(...args); }
  disconnectEvents(id, ...args) { this.#groups.get(id).disconnectEvents(...args); }
  emitEvents(wam, ...args) { this.#groups.get(wam.groupId).emitEvents(wam, ...args); }
}
export function createWamEnvironment(groupId = 'audio-studio', groupKey = 'audio-studio') {
  const group = new StudioWamGroup(groupId, groupKey);
  const environment = new StudioWamEnvironment();
  environment.addGroup(group);
  return { environment, group };
}
if (typeof globalThis.AudioWorkletProcessor === 'function' && !globalThis.webAudioModules) {
  globalThis.webAudioModules = createWamEnvironment().environment;
}
