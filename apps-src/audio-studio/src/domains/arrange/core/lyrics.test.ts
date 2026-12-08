import { describe, expect, it } from 'vitest';
import type { ProjectDoc } from '../../../shared/contract';
import { diffArrangement } from './diff';
import { parseArrangement } from './parse';
import { printArrangement } from './print';

function makeVoiceDoc(lyrics?: string): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'vox-arr',
    title: 'Vox Arr',
    revision: 5,
    sampleRate: 48000,
    tempo: { bpm: 122, sig: [4, 4] },
    bars: 4,
    nextId: { ins: 1, pat: 1, n: 4, lane: 1, clip: 1 },
    samples: [],
    instruments: [
      {
        id: 'ins1',
        name: 'Robot vocal',
        engine: 'voice',
        params: {},
        version: 1,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Hook vocal',
        instrumentId: 'ins1',
        lengthBeats: 8,
        notes: [
          { id: 'n1', pitch: 48, startBeat: 0, durBeats: 2, velocity: 0.9 },
          { id: 'n2', pitch: 50, startBeat: 2, durBeats: 2, velocity: 0.9 },
          { id: 'n3', pitch: 52, startBeat: 4, durBeats: 2, velocity: 0.9 },
          { id: 'n4', pitch: 55, startBeat: 6, durBeats: 2, velocity: 0.9 },
        ],
        ...(lyrics !== undefined ? { lyrics } : {}),
      },
    ],
    sections: [],
    lanes: [
      {
        id: 'lane1',
        name: 'Robot vocal',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: 0,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'robot-vocal',
      },
    ],
    clips: [
      {
        id: 'clip1',
        laneId: 'lane1',
        startBeat: 0,
        lengthBeats: 8,
        source: { kind: 'pattern', patternId: 'pat1' },
        offsetBeats: 0,
        loop: false,
        gainDb: 0,
      },
    ],

  };
}

describe('@aus-arr 1 pattern lyrics (§8)', () => {
  it('round-trips lyrics with 0 ops in arrangement, full, and overview detail', () => {
    const doc = makeVoiceDoc('one two three four');

    for (const detail of ['arrangement', 'full', 'overview'] as const) {
      const printed = printArrangement(doc, { detail });
      expect(printed.ok).toBe(true);
      if (!printed.ok) continue;

      if (detail === 'overview') {
        expect(printed.text).not.toContain('  lyrics ');
      } else {
        expect(printed.text).toContain('  lyrics "one two three four"');
      }

      const parsed = parseArrangement(printed.text);
      expect(parsed.errors).toEqual([]);
      const diff = diffArrangement(doc, parsed);
      expect(diff.ok).toBe(true);
      if (diff.ok) {
        expect(diff.ops).toHaveLength(0);
      }
    }
  });

  it('diffs edited, cleared, and newly added pattern lyrics cleanly', () => {
    const doc = makeVoiceDoc('one two three four');
    const printed = printArrangement(doc, { detail: 'full' });
    expect(printed.ok).toBe(true);
    if (!printed.ok) return;

    // 1. Edit lyrics
    const edited = printed.text.replace('  lyrics "one two three four"', '  lyrics "lift it, lock it"');
    const diffEdit = diffArrangement(doc, parseArrangement(edited));
    expect(diffEdit.ok).toBe(true);
    if (diffEdit.ok) {
      expect(diffEdit.ops).toEqual([{ op: 'pattern.set', id: 'pat1', lyrics: 'lift it, lock it' }]);
    }

    // 2. Remove lyrics line -> clears lyrics
    const cleared = printed.text
      .split('\n')
      .filter((l) => !l.trim().startsWith('lyrics '))
      .join('\n');
    const diffClear = diffArrangement(doc, parseArrangement(cleared));
    expect(diffClear.ok).toBe(true);
    if (diffClear.ok) {
      expect(diffClear.ops).toEqual([{ op: 'pattern.set', id: 'pat1', lyrics: null }]);
    }

    // 3. New '+' pattern with lyrics
    const withNewPat = `${printed.text}\npattern + "Chorus" inst=ins1 len=1bar\n  lyrics "hello world"\n  + C4 @1:1 2b v0.90\n  + E4 @1:3 2b v0.90`;
    const diffNew = diffArrangement(doc, parseArrangement(withNewPat));
    expect(diffNew.ok).toBe(true);
    if (diffNew.ok) {
      const addPat = diffNew.ops.find((o) => o.op === 'pattern.add');
      expect(addPat).toEqual({
        op: 'pattern.add',
        name: 'Chorus',
        instrumentId: 'ins1',
        lengthBeats: 4,
        lyrics: 'hello world',
      });
    }
  });
});
