import fs from 'node:fs';
import path from 'node:path';
import { BUILT_IN_ENGINES } from '../src/domains/synth/core/registry';
import { AUTO_PARAMS } from '../src/domains/arrange/core/units';
import { schemaControls } from './capability-controls';
import registry from '../src/domains/plugin/registry.json';
import { curatedPluginDescriptor } from '../src/domains/plugin/registry';

const pluginDir = path.resolve('library/plugins');
export function capabilityReferences(): Set<string> {
  const refs = new Set<string>();
  for (const control of schemaControls()) refs.add(control.ref);
  for (const engine of BUILT_IN_ENGINES) for (const param of engine.params) refs.add(`native:${engine.kind}.${param.path}`);
  for (const param of AUTO_PARAMS) refs.add(param.startsWith('master.') ? param : `lane.${param}`);
  for (const item of registry) for (const param of curatedPluginDescriptor(item.name).descriptor.parameters) refs.add(`wam:${item.name}.${param.id}`);
  for (const name of fs.readdirSync(pluginDir).sort()) {
    const file = path.join(pluginDir, name, 'plugin.json');
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const param of manifest.parameters) refs.add(`wam:${manifest.id}.${param.id}`);
  }
  return refs;
}

/** References are written as `knob: namespace.parameter` in Markdown or JSON strings. */
export function unknownKnobReferences(text: string, known: ReadonlySet<string>): string[] {
  return [...text.matchAll(/\bknob:\s*([a-zA-Z0-9_:.-]+)/g)].map(match => match[1]).filter(ref => !known.has(ref));
}
