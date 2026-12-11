import type { PluginParameter, PluginPin, UiApi } from '../../shared/contract';

interface Descriptor {
  id: string; version: string; kind: 'instrument' | 'effect'; processor: string; processorName: string;
  parameters: PluginParameter[]; state: Record<string, unknown>; files: Record<string, string>;
}
interface Installed { pin: PluginPin; descriptor: Descriptor }
const contextLoads = new WeakMap<AudioContext, { environment?: Promise<void>; modules: Map<string, { hash: string; load: Promise<void> }> }>();

export interface BrowserWam {
  node: AudioWorkletNode;
  schedule(event: { type: 'wam-midi' | 'wam-automation'; time: number; data: unknown }): void;
  destroy(): void;
}

/** Instantiate the same pinned processor source used by offline rendering. */
export async function createBrowserWam(context: AudioContext, api: UiApi, pin: PluginPin, state?: Record<string, unknown>, seedText?: string): Promise<BrowserWam> {
  const result = await api.get<{ plugins: Installed[] }>(`plugins/${encodeURIComponent(pin.id)}`);
  const installed = result.plugins.find((item) => item.pin.version === pin.version && item.pin.sha256 === pin.sha256);
  if (!installed) throw new Error('Pinned plugin is not installed.');
  const descriptor = installed.descriptor;
  let loads = contextLoads.get(context);
  if (!loads) { loads = { modules: new Map() }; contextLoads.set(context, loads); }
  if (!loads.environment) loads.environment = context.audioWorklet.addModule(new URL('./wam-env.mjs', import.meta.url));
  await loads.environment;
  const resourceUrl = (name: string) => api.url(`plugins/${encodeURIComponent(pin.id)}/${encodeURIComponent(pin.version)}/resource/${encodeURIComponent(name)}?sha256=${encodeURIComponent(pin.sha256)}`);
  const existing = loads.modules.get(descriptor.processorName);
  if (existing && existing.hash !== pin.sha256) throw new Error(`Processor name ${descriptor.processorName} is already registered for another plugin.`);
  if (!existing) loads.modules.set(descriptor.processorName, { hash: pin.sha256, load: context.audioWorklet.addModule(resourceUrl(descriptor.processor)) });
  await loads.modules.get(descriptor.processorName)!.load;
  const wasm: Record<string, WebAssembly.Module> = {};
  for (const name of Object.keys(descriptor.files).filter((file) => file.endsWith('.wasm'))) {
    const response = await fetch(resourceUrl(name));
    if (!response.ok) throw new Error(`Cannot load plugin resource ${name}.`);
    wasm[name] = await WebAssembly.compile(await response.arrayBuffer());
  }
  const seedBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seedText ?? (pin.id + '@' + pin.version)));
  const seed = new DataView(seedBytes).getUint32(0, true);
  const node = new AudioWorkletNode(context, descriptor.processorName, {
    numberOfInputs: descriptor.kind === 'instrument' ? 0 : 1, numberOfOutputs: 1, outputChannelCount: [2],
    processorOptions: { groupId: 'audio-studio', moduleId: pin.id, instanceId: crypto.randomUUID(), useSab: false, wasm, seed },
  });
  let nextId = 1;
  const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  node.port.onmessage = ({ data }) => {
    if (!data || !Number.isInteger(data.id)) return;
    const request = pending.get(data.id); if (!request) return;
    pending.delete(data.id); clearTimeout(request.timer);
    if (data.content === 'error') request.reject(new Error(`WAM request ${data.response} failed.`)); else request.resolve();
  };
  const request = (name: string, content: unknown) => new Promise<void>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`WAM ${name} timed out.`)); }, 5000);
    pending.set(id, { resolve, reject, timer }); node.port.postMessage({ id, request: name, content });
  });
  try { await request('initialize/processor', {}); await request('set/state', { state: state ?? descriptor.state }); }
  catch (error) { node.port.postMessage({ destroy: true }); node.disconnect(); throw error; }
  return {
    node,
    schedule(event) { node.port.postMessage({ id: nextId++, request: 'add/event', content: { event } }); },
    destroy() {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('WAM destroyed.')); }
      pending.clear(); node.port.postMessage({ destroy: true }); node.disconnect();
    },
  };
}
