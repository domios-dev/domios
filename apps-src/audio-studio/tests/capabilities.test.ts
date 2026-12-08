import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateCapabilityDocuments, nativeBindings } from '../scripts/generate-capabilities';
import { BUILT_IN_ENGINES } from '../src/domains/synth/core/registry';
import { EXPRESSION_VARIABLES, EXPRESSION_CONSTANTS, EXPRESSION_FUNCTION_ARITIES } from '../src/domains/synth/core/expression';
import { searchEntries } from '../src/domains/essence/cli.mjs';

const library = path.resolve('library');

describe('capability catalog', () => {
  it('matches its source definitions', () => {
    for (const [id, text] of Object.entries(generateCapabilityDocuments())) {
      expect(fs.readFileSync(path.join(library, `knowledge/${id}.md`), 'utf8')).toBe(text);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(id === 'capabilities' ? 2048 : 8192);
    }
  });

  it('is indexed for filter cutoff curve', () => {
    expect(searchEntries('filter cutoff curve').map((entry: { id: string }) => entry.id)).toContain('capabilities');
  });
  it('binds every declared native parameter to its graph or runtime', () => {
    const unbound = BUILT_IN_ENGINES.flatMap(engine => engine.params.filter(param => !nativeBindings(engine, param.path).length).map(param => `${engine.kind}.${param.path}`));
    expect(unbound).toEqual([]);
    expect(nativeBindings(BUILT_IN_ENGINES[0], 'missing.control')).toEqual([]);
  });
  it('documents the expression registry and current pitch guidance', () => {
    const docs = generateCapabilityDocuments();
    for (const variable of EXPRESSION_VARIABLES) expect(docs['capabilities-automation']).toContain(`\`${variable}\``);
    for (const constant of Object.keys(EXPRESSION_CONSTANTS)) expect(docs['capabilities-automation']).toContain(`\`${constant}\``);
    for (const [name, arity] of Object.entries(EXPRESSION_FUNCTION_ARITIES)) expect(docs['capabilities-automation']).toContain(`\`${name}/${arity}\``);
    expect(docs['capabilities-cookbook']).toContain('--pitch-expression');
    expect(docs['capabilities-cookbook']).not.toContain('await integration');
    expect(docs.capabilities).toContain('great-track-playbook');
  });
});
