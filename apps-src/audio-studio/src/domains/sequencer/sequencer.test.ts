import { produce } from 'immer';
import { describe, expect, it } from 'vitest';
import type {
  ApplyContext,
  CliApi,
  IdPrefix,
  Op,
  OpsResult,
  ProjectDoc,
} from '../../shared/contract';
import sequencerCli from './cli.mjs';
import {
  formatDuration,
  formatPitch,
  formatPosition,
  parseDuration,
  parseNoteSpec,
  parsePitch,
  parsePosition,
  parseVelocity,
} from './core/tokens';
import sequencerDomain from './server';

class RefusalError extends Error {
  readonly rule: string;
  readonly id?: string;
  constructor(rule: string, message: string, id?: string) {
    super(message);
    this.rule = rule;
    this.id = id;
  }
}

function makeDoc(): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 0,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: { ins: 2, pat: 1, n: 1, lane: 2, clip: 1 },
    samples: [],
    instruments: [{ id: 'ins1', name: 'Bass', engine: 'subtractive', params: {}, version: 1 }],
    patterns: [],
    sections: [],
    lanes: [
      {
        id: 'lane1',
        name: 'Bass',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: 0,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'bass',
      },
    ],
    clips: [],

  };
}

function applyOpsLocal(doc: ProjectDoc, ops: Op[], dryRun = false): { doc: ProjectDoc; result: OpsResult } {
  const newIds: Record<string, string> = {};
  const added: string[] = [];
  const nextDoc = produce(doc, (draft) => {
    ops.forEach((rawOp, idx) => {
      const handler = sequencerDomain.ops?.[rawOp.op];
      if (!handler) throw new Error(`Unknown op ${rawOp.op}`);
      const parsed = handler.schema.parse(rawOp);
      const ctx: ApplyContext = {
        actor: { kind: 'agent', label: 'test' },
        newId(prefix: IdPrefix) {
          const n = draft.nextId[prefix] ?? 1;
          draft.nextId[prefix] = n + 1;
          const id = `${prefix}${n}`;
          if (!newIds[`+${idx}`]) newIds[`+${idx}`] = id;
          added.push(id);
          return id;
        },
        refuse(rule: string, message: string, id?: string): never {
          throw new RefusalError(rule, message, id);
        },
        services: {},
      };
      handler.apply(draft, parsed, ctx);
    });
    if (!dryRun) {
      draft.revision += 1;
    }
  });

  return {
    doc: dryRun ? doc : nextDoc,
    result: {
      revision: dryRun ? doc.revision : nextDoc.revision,
      entryId: dryRun ? null : `e${nextDoc.revision}`,
      applied: ops.length,
      dryRun,
      diff: { added, updated: [], removed: [] },
      summary: `${ops.length} op(s)`,
      newIds,
    },
  };
}

describe('sequencer tokens', () => {
  it('parses and formats pitch, position, duration, velocity, and note specs', () => {
    expect(parsePitch('C4')).toBe(60);
    expect(parsePitch('E1')).toBe(28);
    expect(parsePitch('Db4')).toBe(61);
    expect(parsePitch('C#4')).toBe(61);
    expect(parsePitch('m61')).toBe(61);
    expect(parsePitch('C-1')).toBe(0);
    expect(parsePitch('G9')).toBe(127);
    expect(formatPitch(60)).toBe('C4');
    expect(formatPitch(28)).toBe('E1');

    expect(parsePosition('@1:1', 4)).toBe(0);
    expect(parsePosition('@1:2.5', 4)).toBe(1.5);
    expect(parsePosition('@5:1', 4)).toBe(16);
    expect(formatPosition(1.5, 4)).toBe('@1:2.5');
    expect(formatPosition(16, 4)).toBe('@5:1');

    expect(parseDuration('2bar', 4)).toBe(8);
    expect(parseDuration('0.5b', 4)).toBe(0.5);
    expect(formatDuration(8, 4)).toBe('2bar');
    expect(formatDuration(0.5, 4)).toBe('0.5b');

    expect(parseVelocity('v0.9')).toBe(0.9);
    expect(parseNoteSpec('E1@1:1/0.5b v0.9', 4)).toEqual({
      pitch: 28,
      startBeat: 0,
      durBeats: 0.5,
      velocity: 0.9,
    });
    expect(parseNoteSpec('G1 @1:3 1b v0.80', 4)).toEqual({
      pitch: 31,
      startBeat: 2,
      durBeats: 1,
      velocity: 0.8,
    });
  });
});

describe('sequencer ops (pattern.*, note.*)', () => {
  it('sets, validates and clears a note-local pitch expression', () => {
    let doc = makeDoc();
    ({ doc } = applyOpsLocal(doc, [{ op: 'pattern.add', name: 'riff', lengthBeats: 4 }]));
    ({ doc } = applyOpsLocal(doc, [{ op: 'note.add', patternId: 'pat1', pitch: 60, startBeat: 0, durBeats: 1, velocity: 1, pitchExpression: '12*exp(-14*t)' }]));
    expect(doc.patterns[0].notes[0].pitchExpression).toBe('12*exp(-14*t)');
    expect(() => applyOpsLocal(doc, [{ op: 'note.set', id: 'n1', pitchExpression: 'globalThis.process' }])).toThrow(/Expression/);
    ({ doc } = applyOpsLocal(doc, [{ op: 'note.set', id: 'n1', pitchExpression: null }]));
    expect(doc.patterns[0].notes[0].pitchExpression).toBeUndefined();
  });
  it('clears and replaces all notes in a single sequencer op', () => {
    let doc = makeDoc();
    ({ doc } = applyOpsLocal(doc, [{ op: 'pattern.add', name: 'riff', lengthBeats: 8 }]));
    ({ doc } = applyOpsLocal(doc, [{
      op: 'note.add', patternId: 'pat1', notes: [
        { pitch: 60, startBeat: 0, durBeats: 1, velocity: 0.8 },
        { pitch: 62, startBeat: 2, durBeats: 1, velocity: 0.8 },
      ],
    }]));
    const replaced = applyOpsLocal(doc, [{ op: 'note.replace', patternId: 'pat1', notes: [
      { pitch: 65, startBeat: 0, durBeats: 2, velocity: 0.9 },
    ] }]);
    expect(replaced.doc.patterns[0].notes).toHaveLength(1);
    expect(replaced.doc.patterns[0].notes[0]).toMatchObject({ pitch: 65, startBeat: 0, durBeats: 2 });
    const cleared = applyOpsLocal(replaced.doc, [{ op: 'note.clear', patternId: 'pat1' }]);
    expect(cleared.doc.patterns[0].notes).toEqual([]);
    expect(cleared.result.revision).toBe(replaced.result.revision + 1);
  });

  it('supports pattern.add/set/rm and enforces in_use & out_of_bounds', () => {
    let doc = makeDoc();

    // Add pattern
    ({ doc } = applyOpsLocal(doc, [
      { op: 'pattern.add', name: 'Bass riff', lengthBeats: 8, instrumentId: 'ins1' },
    ]));
    expect(doc.patterns).toHaveLength(1);
    expect(doc.patterns[0]).toMatchObject({ id: 'pat1', name: 'Bass riff', lengthBeats: 8, instrumentId: 'ins1' });

    // Add notes (batch array form + single form)
    ({ doc } = applyOpsLocal(doc, [
      {
        op: 'note.add',
        patternId: 'pat1',
        notes: [
          { pitch: 28, startBeat: 0, durBeats: 0.5, velocity: 0.9 },
          { pitch: 31, startBeat: 5, durBeats: 2, velocity: 0.7 },
        ],
      },
      { op: 'note.add', patternId: 'pat1', pitch: 33, startBeat: 2, durBeats: 1, velocity: 0.8 },
    ]));
    expect(doc.patterns[0].notes.map((n) => n.id)).toEqual(['n1', 'n2', 'n3']);

    // Shortening pattern below note n2 end (7) refuses out_of_bounds
    expect(() =>
      applyOpsLocal(doc, [{ op: 'pattern.set', id: 'pat1', lengthBeats: 6 }]),
    ).toThrowError(/shorter than note n2 end/);

    // Shortening to 7 succeeds
    ({ doc } = applyOpsLocal(doc, [{ op: 'pattern.set', id: 'pat1', lengthBeats: 7 }]));
    expect(doc.patterns[0].lengthBeats).toBe(7);

    // Note validation bounds
    expect(() =>
      applyOpsLocal(doc, [{ op: 'note.add', patternId: 'pat1', pitch: 128, startBeat: 0, durBeats: 1, velocity: 0.8 }]),
    ).toThrowError(/0\.\.127/);
    expect(() =>
      applyOpsLocal(doc, [{ op: 'note.add', patternId: 'pat1', pitch: 60, startBeat: 0, durBeats: 1, velocity: 1.5 }]),
    ).toThrowError(/0\.\.1/);
    expect(() =>
      applyOpsLocal(doc, [{ op: 'note.add', patternId: 'pat1', pitch: 60, startBeat: 6.5, durBeats: 1, velocity: 0.8 }]),
    ).toThrowError(/exceeds pattern length/);

    // Modify notes (batch & single) and remove notes
    ({ doc } = applyOpsLocal(doc, [
      { op: 'note.set', patternId: 'pat1', id: 'n1', pitch: 30, velocity: 0.5 },
      { op: 'note.set', notes: [{ id: 'n3', durBeats: 1.5 }] },
    ]));
    expect(doc.patterns[0].notes.find((n) => n.id === 'n1')).toMatchObject({ pitch: 30, velocity: 0.5 });
    expect(doc.patterns[0].notes.find((n) => n.id === 'n3')).toMatchObject({ durBeats: 1.5 });

    ({ doc } = applyOpsLocal(doc, [{ op: 'note.rm', patternId: 'pat1', ids: ['n2', 'n3'] }]));
    expect(doc.patterns[0].notes.map((n) => n.id)).toEqual(['n1']);

    // Reference pat1 from a clip -> pattern.rm refuses in_use
    const docWithClip: ProjectDoc = {
      ...doc,
      clips: [
        {
          id: 'clip1',
          laneId: 'lane1',
          startBeat: 0,
          lengthBeats: 8,
          source: { kind: 'pattern', patternId: 'pat1' },
          offsetBeats: 0,
          loop: true,
          gainDb: 0,
        },
      ],
    };
    let caught: unknown;
    try {
      applyOpsLocal(docWithClip, [{ op: 'pattern.rm', id: 'pat1' }]);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RefusalError);
    expect((caught as RefusalError).rule).toBe('in_use');

    // Without clip, pattern.rm succeeds
    ({ doc } = applyOpsLocal(doc, [{ op: 'pattern.rm', id: 'pat1' }]));
    expect(doc.patterns).toHaveLength(0);
  });
});

describe('sequencer CLI', () => {
  it('runs pattern new/ls/show/set/rm and note add/set/rm against CliApi', async () => {
    let doc = makeDoc();
    const outputs: Array<{ value: unknown; human?: string }> = [];

    const api: CliApi = {
      project: 'demo',
      requireProject: () => 'demo',
      json: false,
      async get<T = unknown>(p: string): Promise<T> {
        if (p === 'projects/demo') return structuredClone(doc) as T;
        throw new Error(`Unexpected GET ${p}`);
      },
      async getText() {
        return '';
      },
      async getBytes() {
        return new Uint8Array();
      },
      async post() {
        throw new Error('Unexpected POST');
      },
      async postBytes() {
        return new Uint8Array();
      },
      async ops(ops, opts) {
        const applied = applyOpsLocal(doc, ops, Boolean(opts?.dryRun));
        doc = applied.doc;
        return applied.result;
      },
      events() {
        return { stop() {}, done: Promise.resolve() };
      },
      print(value, human) {
        outputs.push({ value, human: typeof human === 'function' ? human() : human });
      },
      fail(msg): never {
        throw new Error(msg);
      },
    };

    await sequencerCli.nouns.pattern.verbs.new.run(
      { _: [], flags: { name: 'Bass riff', len: '2bar', inst: 'ins1' } },
      api,
    );
    expect(doc.patterns).toHaveLength(1);
    expect(doc.patterns[0].lengthBeats).toBe(8);

    await sequencerCli.nouns.note.verbs.add.run(
      { _: ['pat1', 'E1@1:1/0.5b v0.9', 'G1@1:2/0.5b v0.7'], flags: {} },
      api,
    );
    expect(doc.patterns[0].notes).toHaveLength(2);
    expect(doc.patterns[0].notes[0]).toMatchObject({ pitch: 28, startBeat: 0, durBeats: 0.5, velocity: 0.9 });

    await sequencerCli.nouns.pattern.verbs.show.run({ _: ['pat1'], flags: {} }, api);
    const shown = outputs[outputs.length - 1].human ?? '';
    expect(shown).toContain('pattern pat1 "Bass riff"');
    expect(shown).toContain('n1 E1 @1:1 0.5b v0.90');

    await sequencerCli.nouns.note.verbs.set.run(
      { _: ['pat1', 'n2'], flags: { pitch: 'A1', vel: 'v0.85' } },
      api,
    );
    expect(doc.patterns[0].notes[1]).toMatchObject({ pitch: 33, velocity: 0.85 });

    await sequencerCli.nouns.note.verbs.rm.run({ _: ['pat1', 'n2'], flags: {} }, api);
    expect(doc.patterns[0].notes).toHaveLength(1);

    await sequencerCli.nouns.pattern.verbs.set.run(
      { _: ['pat1'], flags: { name: 'Sub riff', len: '1bar' } },
      api,
    );
    expect(doc.patterns[0]).toMatchObject({ name: 'Sub riff', lengthBeats: 4 });

    await sequencerCli.nouns.pattern.verbs.ls.run({ _: [], flags: {} }, api);
    expect(outputs[outputs.length - 1].human).toContain('pat1 "Sub riff"');

    await sequencerCli.nouns.pattern.verbs.rm.run({ _: ['pat1'], flags: {} }, api);
    expect(doc.patterns).toHaveLength(0);
  });
});
