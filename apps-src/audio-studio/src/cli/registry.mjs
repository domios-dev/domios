import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import coreNounsModule from './core-nouns.mjs';

const DEFAULT_DOMAINS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'domains');
const DOMAIN_BY_NOUN = Object.fromEntries(Object.entries({
  arrange: ['arrange', 'lane', 'clip', 'section', 'auto', 'ask'],
  sequencer: ['pattern', 'note'],
  synth: ['engine', 'instrument', 'preset', 'kit'],
  essence: ['essence'],
  library: ['sample', 'slice', 'library'],
  render: ['save', 'render', 'info', 'export', 'mix'],
  review: ['listen', 'cue'],
  perception: ['describe', 'look'],
  analysis: ['analysis'],
  plugin: ['plugin'],
}).flatMap(([domain, names]) => names.map((name) => [name, domain])));

/**
 * @param {{ domainsDir?: string; extraModules?: Array<{ nouns: Record<string, unknown> }>; noun?: string }} [opts]
 */
export async function loadCliRegistry({ domainsDir = DEFAULT_DOMAINS_DIR, extraModules = [], noun } = {}) {
  const nouns = new Map();
  const ownerByNoun = new Map();

  function registerModule(mod, sourceLabel) {
    if (!mod || !mod.nouns || typeof mod.nouns !== 'object') {
      throw new Error(`Invalid CLI module "${sourceLabel}": expected default export { nouns }.`);
    }
    for (const [nounName, def] of Object.entries(mod.nouns)) {
      const existing = ownerByNoun.get(nounName);
      if (existing) {
        throw new Error(
          `Duplicate CLI noun "${nounName}" in "${sourceLabel}" (already registered by "${existing}").`,
        );
      }
      ownerByNoun.set(nounName, sourceLabel);
      nouns.set(nounName, def);
    }
  }

  registerModule(coreNounsModule, 'core');

  if (fs.existsSync(domainsDir)) {
    const builtin = path.resolve(domainsDir) === DEFAULT_DOMAINS_DIR;
    const selected = builtin && noun && !extraModules.length
      ? (Object.hasOwn(coreNounsModule.nouns, noun) ? '' : DOMAIN_BY_NOUN[noun])
      : undefined;
    const entries = fs.readdirSync(domainsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const files = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (selected !== undefined && entry.name !== selected) continue;
      const cliFile = path.join(domainsDir, entry.name, 'cli.mjs');
      if (!fs.existsSync(cliFile)) continue;
      files.push({ cliFile, name: entry.name });
    }
    const modules = await Promise.all(files.map(({ cliFile }) => import(pathToFileURL(cliFile).href)));
    for (let i = 0; i < files.length; i += 1) {
      registerModule(modules[i].default, `domains/${files[i].name}`);
    }
  }

  for (let i = 0; i < extraModules.length; i += 1) {
    registerModule(extraModules[i], `extra[${i}]`);
  }

  return nouns;
}
