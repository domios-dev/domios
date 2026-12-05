import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../../server/app';
import type { ProjectDoc } from '../../../shared/contract';
import arrangeCli from '../cli.mjs';
import { applyArrangementText } from './apply';
import { diffArrangement } from './diff';
import { parseArrangement } from './parse';
import { printArrangement } from './print';
import { formatAutoSummary, formatDrive, formatFilter, parseDriveAttr, parseFilterAttr } from './units';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-grit-auto-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('A18–A20 arrange parse/print/diff/ops/CLI', () => {
  it('round-trips lane drive, resonant filter, and automation lines cleanly with zero ops on re-apply', () => {
    const doc: ProjectDoc = {
      schema: 'aus.project/1',
      slug: 'paris-house',
      title: 'Paris House',
      revision: 5,
      sampleRate: 48000,
      tempo: { bpm: 126, sig: [4, 4] },
      bars: 16,
      nextId: { ins: 3, pat: 2, lane: 3, clip: 2 },
      samples: [],
      instruments: [
        { id: 'ins1', name: 'Bass', engine: 'subtractive', params: {}, version: 1 },
        { id: 'ins2', name: 'Acid', engine: 'subtractive', params: {}, version: 1 },
      ],
      patterns: [
        { id: 'pat1', name: 'Riff', instrumentId: 'ins2', lengthBeats: 16, notes: [] },
      ],
      sections: [],
      lanes: [
        {
          id: 'lane1',
          name: 'Drums',
          kind: 'audio',
          gainDb: -2,
          pan: 0,
          mute: false,
          solo: false,
          stem: 'drums',
          drive: { mode: 'crush', amount: 0.5, toneHz: 6000, downsample: 4 },
        },
        {
          id: 'lane2',
          name: 'Acid Synth',
          kind: 'instrument',
          instrumentId: 'ins2',
          gainDb: -4,
          pan: 0.1,
          mute: false,
          solo: false,
          stem: 'acid-synth',
          drive: { mode: 'tanh', amount: 0.3, toneHz: 4500 },
          filter: { mode: 'lp', cutoffHz: 180, res: 0.65 },
        },
      ],
      clips: [
        {
          id: 'clip1',
          laneId: 'lane2',
          startBeat: 0,
          lengthBeats: 64,
          source: { kind: 'pattern', patternId: 'pat1' },
          offsetBeats: 0,
          loop: true,
          gainDb: 0,
        },
      ],

      automation: [
        {
          target: 'lane2',
          param: 'filter.cutoff',
          points: [
            { beat: 0, value: 180 },
            { beat: 32, value: 6000, curve: 'exp' },
            { beat: 48, value: 400, curve: 'lin' },
          ],
        },
        {
          target: 'lane2',
          param: 'drive.amount',
          points: [
            { beat: 0, value: 0.2 },
            { beat: 32, value: 0.85, curve: 'exp' },
            { beat: 48, value: 0.3, curve: 'step' },
          ],
        },
        {
          target: 'master',
          param: 'master.gain',
          points: [
            { beat: 0, value: 0 },
            { beat: 48, value: -6, curve: 'lin' },
          ],
        },
      ],
    };

    const printed = printArrangement(doc, { detail: 'arrangement' });
    expect(printed.ok).toBe(true);
    if (!printed.ok) return;

    expect(printed.text).toContain('drive=crush:0.5:6000Hz:x4');
    expect(printed.text).toContain('drive=tanh:0.3:4500Hz filter=lp:180Hz:0.65');
    expect(printed.text).toContain('auto lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp 13:1=400Hz:lin');
    expect(printed.text).toContain('auto lane2 drive.amount 1:1=0.2 9:1=0.85:exp 13:1=0.3:step');
    expect(printed.text).toContain('auto master master.gain 1:1=0dB 13:1=-6dB:lin');

    const parsed = parseArrangement(printed.text, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    expect(parsed.automation).toHaveLength(3);

    const diff = diffArrangement(doc, parsed);
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      expect(diff.ops).toEqual([]);
    }

    // Format compact summary matches expected human/agent form
    expect(formatAutoSummary(doc.automation![0], doc.tempo.sig)).toBe(
      'lane2 filter.cutoff 180→6000Hz bars 1–9 exp, 6000→400Hz bars 9–13 lin',
    );

    // Attr helpers round-trip
    const dParsed = parseDriveAttr('fold:0.75:3.5kHz');
    expect(dParsed.ok).toBe(true);
    if (dParsed.ok && dParsed.value) {
      expect(formatDrive(dParsed.value)).toBe('fold:0.75:3500Hz');
    }
    const fParsed = parseFilterAttr('bp:1.2kHz:0.5');
    expect(fParsed.ok).toBe(true);
    if (fParsed.ok && fParsed.value) {
      expect(formatFilter(fParsed.value)).toBe('bp:1200Hz:0.5');
    }
  });

  it('applies, edits, clears, and undoes drive, filter, and automation via arrangement apply and aus auto CLI', async () => {
    const dir = await makeTempDir();
    const { ctx, store } = await createServerApp({ workspaceDir: dir });
    await store.create('acid', 'Acid');
    await store.applyOps('acid', {
      expectedRevision: 0,
      actor: { kind: 'agent' },
      ops: [
        { op: 'project.set', bpm: 128, bars: 16 },
        { op: 'instrument.add', name: 'Acid', engine: 'subtractive' },
        { op: 'lane.add', name: 'Bass', kind: 'instrument', instrumentId: 'ins1' },
        { op: 'lane.add', name: 'Lead', kind: 'instrument', instrumentId: 'ins1' },
      ],
    });

    // Helper fake CLI API wired directly to store
    const makeCliApi = () => {
      const outputs: Array<{ value: unknown; text: string }> = [];
      const api = {
        project: 'acid',
        json: false,
        requireProject: () => 'acid',
        get: async () => store.get('acid'),
        ops: async (ops: any[], opts?: { dryRun?: boolean }) => {
          const cur = await store.get('acid');
          return store.applyOps('acid', {
            expectedRevision: cur.revision,
            actor: { kind: 'agent' },
            ops,
            dryRun: opts?.dryRun,
          });
        },
        print: (value: unknown, human?: string | (() => string)) => {
          const text = typeof human === 'function' ? human() : (human ?? JSON.stringify(value));
          outputs.push({ value, text });
        },
        fail: (msg: string) => {
          throw new Error(msg);
        },
      };
      return { api, outputs };
    };

    const { api, outputs } = makeCliApi();

    // 1. CLI: lane set --drive and --filter
    await arrangeCli.nouns.lane.verbs.set.run(
      { _: ['lane2'], flags: { drive: 'tanh:0.35:4500Hz', filter: 'lp:180Hz:0.7' } },
      api,
    );
    let doc = await store.get('acid');
    expect(doc.lanes[1].drive).toEqual({ mode: 'tanh', amount: 0.35, toneHz: 4500 });
    expect(doc.lanes[1].filter).toEqual({ mode: 'lp', cutoffHz: 180, res: 0.7 });

    // 2. CLI: auto set, ls, clear
    await arrangeCli.nouns.auto.verbs.set.run(
      { _: ['lane2', 'filter.cutoff', '1:1=180Hz', '9:1=6000Hz:exp', '13:1=400Hz:lin'], flags: {} },
      api,
    );
    await arrangeCli.nouns.auto.verbs.set.run(
      { _: ['master', 'master.gain', '1:1=0dB', '9:1=-3dB:lin'], flags: {} },
      api,
    );
    await arrangeCli.nouns.auto.verbs.ls.run({ _: [], flags: {} }, api);
    expect(outputs.at(-1)!.text).toContain('auto lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp 13:1=400Hz:lin');
    expect(outputs.at(-1)!.text).toContain('auto master master.gain 1:1=0dB 9:1=-3dB:lin');

    for (const [param, value] of [['master.pump.depth', '0.5'], ['master.punch.attack', '-0.3'], ['master.glue.threshold', '-20'], ['master.mb.low.threshold', '-24'], ['master.width', '1.2']]) {
      await arrangeCli.nouns.auto.verbs.set.run({ _: ['master', param, `1:1=${value}`], flags: {} }, api);
      expect((await store.get('acid')).automation?.some((curve) => curve.param === param)).toBe(true);
      await arrangeCli.nouns.auto.verbs.clear.run({ _: ['master', param], flags: {} }, api);
    }

    // 3. Apply arrangement text: omit master.gain auto (deletes it), keep lane2 drive/filter unchanged when omitted
    doc = await store.get('acid');
    const printed = printArrangement(doc, { detail: 'arrangement' });
    expect(printed.ok).toBe(true);
    if (!printed.ok) return;

    const editedText = printed.text
      .split('\n')
      .filter((l) => !l.startsWith('auto master'))
      .join('\n');
    const applyRes = await applyArrangementText(ctx, 'acid', { text: editedText });
    expect(applyRes.ok).toBe(true);

    doc = await store.get('acid');
    expect(doc.automation).toHaveLength(1);
    expect(doc.automation![0].target).toBe('lane2');

    // 4. Undo restores the cleared master.gain automation!
    if (applyRes.ok && applyRes.entryId) {
      await store.undo('acid', applyRes.entryId, doc.revision, { kind: 'agent' });
      doc = await store.get('acid');
      expect(doc.automation).toHaveLength(2);
    }

    // 5. CLI: auto clear lane2
    await arrangeCli.nouns.auto.verbs.clear.run({ _: ['lane2', 'filter.cutoff'], flags: {} }, api);
    doc = await store.get('acid');
    expect(doc.automation).toHaveLength(1);
    expect(doc.automation![0].target).toBe('master');
  });
});
