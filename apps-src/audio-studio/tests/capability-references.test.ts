import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { capabilityReferences, unknownKnobReferences } from '../scripts/capability-references';

const library = path.resolve('library');
describe('knob references', () => {
  it('rejects unknown references and accepts known targets', () => {
    const known = capabilityReferences();
    expect(unknownKnobReferences('knob: lane.filter.cutoff; knob: lane.fake', known)).toEqual(['lane.fake']);
  });
  it('resolves every explicit reference in notes and essences', () => {
    const known = capabilityReferences();
    const errors: string[] = [];
    function inspect(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) inspect(file);
        else if (entry.isFile() && /\.(md|json)$/.test(entry.name)) {
          for (const ref of unknownKnobReferences(fs.readFileSync(file, 'utf8'), known)) errors.push(`${path.relative(library, file)}: ${ref}`);
        }
      }
    }
    for (const dir of ['knowledge', 'essences']) inspect(path.join(library, dir));
    expect(errors).toEqual([]);
  });
  it('resolves recipe patch and variation parameter names', () => {
    const known = capabilityReferences();
    const errors: string[] = [];
    const dir = path.join(library, 'essences');
    for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.json'))) {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const recipe = entry.recipe;
      if (recipe.type === 'effect') {
        for (const ref of Object.keys(entry.params)) {
          if (!known.has(ref) || !entry.knobReferences?.includes(`knob: ${ref}`)) errors.push(`${file}: invalid effect variation ${ref}`);
        }
        continue;
      }
      const prefix = recipe.type === 'native' ? `native:${recipe.engine}` : recipe.type === 'sampler' ? 'native:sampler' : `wam:${recipe.plugin}`;
      for (const name of new Set([...Object.keys(entry.params), ...Object.keys(recipe.type === 'native' || recipe.type === 'sampler' ? recipe.patch : recipe.state)])) {
        const ref = `${prefix}.${name}`;
        if (!known.has(ref)) errors.push(`${file}: ${ref}`);
        if (!entry.knobReferences?.includes(`knob: ${ref}`)) errors.push(`${file}: missing reference ${ref}`);
      }
    }
    expect(errors).toEqual([]);
  });
});
