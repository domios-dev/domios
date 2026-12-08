import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { loadEntries, searchEntries } from '../src/domains/essence/cli.mjs';
import { compileExpression } from '../src/domains/synth/core/expression';

describe('synth knowledge search', () => {
  it('loads unique documented notes and finds a deep braam with an exact tag filter', () => {
    const entries = loadEntries();
    expect(entries.length).toBeGreaterThanOrEqual(14);
    expect(new Set(entries.map((e: { key: string }) => e.key)).size).toBe(entries.length);
    expect(searchEntries('deep braam', ['braam']).map((e: { id: string }) => e.id)).toContain('braam');
    expect(searchEntries('deep braam', ['nonexistent'])).toHaveLength(0);
  });

  it('indexes every sourced research note recursively', () => {
    const dir = path.resolve(import.meta.dirname, '../library/knowledge/research');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.md') && f !== 'README.md');
    expect(files.length).toBeGreaterThanOrEqual(20);
    const entries = loadEntries();
    for (const file of files) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(Buffer.byteLength(text, 'utf8'), file).toBeLessThanOrEqual(6144);
      expect(text, file).toMatch(/\*\*Verified-source:\*\* .+https?:\/\/\S+/);
      const id = /^id: ([a-z0-9-]+)$/m.exec(text)?.[1];
      expect(id, file).toBeTruthy();
      expect(entries.some((entry: { key: string }) => entry.key === `knowledge:${id}`), file).toBe(true);
      expect(searchEntries(id).some((entry: { id: string }) => entry.id === id), file).toBe(true);
    }
    expect(searchEntries('groove syncopation').map((entry: { id: string }) => entry.id)).toContain('groove-syncopation-witek');
    expect(fs.statSync(path.resolve(import.meta.dirname, '../library/knowledge/great-track-playbook.md')).size).toBeLessThanOrEqual(6144);
    expect(entries.some((entry: { key: string }) => entry.key === 'knowledge:genre-jazz')).toBe(true);
  });

  it('indexes research-linked composition scores across genres', () => {
    const entries = loadEntries().filter((entry: any) => entry.kind === 'essence' && entry.id.startsWith('composition-'));
    expect(entries).toHaveLength(8);
    for (const entry of entries) {
      expect(entry.genreExamples.length, entry.id).toBeGreaterThanOrEqual(3);
      expect(entry.references.some((ref: any) => ref.source.startsWith('library/knowledge/research/')), entry.id).toBe(true);
      for (const ref of entry.references) expect(fs.existsSync(path.resolve(ref.source)), ref.source).toBe(true);
      for (const curve of entry.recipe.composition.automation) expect(() => compileExpression(curve.expression)).not.toThrow();
      for (const note of entry.recipe.composition.notes) if (note.pitchExpression !== undefined) expect(() => compileExpression(note.pitchExpression)).not.toThrow();
      expect(searchEntries(entry.name).some((item: any) => item.id === entry.id)).toBe(true);
    }
  });
});
