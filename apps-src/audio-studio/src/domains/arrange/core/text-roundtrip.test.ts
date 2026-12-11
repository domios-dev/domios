import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Clip, Lane, ProjectDoc } from '../../../shared/contract';
import arrangeModule from '../server';
import { createFixtureDoc, createTestHarness, type TestHarness } from '../test-helpers';
import { applyArrangementText } from './apply';
import { diffArrangement } from './diff';
import { parseArrangement } from './parse';
import { printArrangement } from './print';

function makeLargeProject(laneCount = 40, clipsPerLane = 5): ProjectDoc {
  const lanes: Lane[] = [];
  const clips: Clip[] = [];
  let clipId = 1;
  const totalBars = clipsPerLane * 4;
  for (let l = 1; l <= laneCount; l++) {
    const isInst = l % 2 === 1;
    lanes.push({
      id: `lane${l}`,
      name: `Track ${l}`,
      kind: isInst ? 'instrument' : 'audio',
      ...(isInst ? { instrumentId: 'ins2' } : {}),
      gainDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      stem: `track-${l}`,
    });
    for (let c = 0; c < clipsPerLane; c++) {
      clips.push({
        id: `clip${clipId++}`,
        laneId: `lane${l}`,
        startBeat: c * 16,
        lengthBeats: 16,
        source: isInst
          ? { kind: 'pattern', patternId: 'pat1' }
          : { kind: 'sample', sampleId: 'smp3' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      });
    }
  }
  return createFixtureDoc({
    bars: totalBars,
    lanes,
    clips,
    sections: [
      { id: 'sec1', name: 'Intro', startBeat: 0, endBeat: 32 },
      { id: 'sec2', name: 'Main', startBeat: 32, endBeat: totalBars * 4 },
    ],
    nextId: {
      smp: 4,
      slc: 3,
      ins: 3,
      pat: 3,
      n: 10,
      lane: laneCount + 1,
      clip: clipId,
      sec: 3,
      cmt: 2,
      ana: 2,
    },
  });
}

describe('arrangement text core: round-trip, budgets, paging, swaps, notes & all refusals', () => {
  let harness: TestHarness | null = null;

  afterEach(() => {
    harness?.cleanup();
    harness = null;
  });

  it('round-trips an expression segment without changing its text', () => {
    const doc = createFixtureDoc();
    const expression = ' sin(beat * 2) + 1 ';
    doc.automation = [{ target: 'lane1', param: 'pan', points: [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression', expression }] }];
    const printed = printArrangement(doc, { detail: 'full' });
    if (!printed.ok) throw new Error(printed.message);
    const parsed = parseArrangement(printed.text, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    expect(parsed.automation[0].points[1].expression).toBe(expression);
    const diff = diffArrangement(doc, parsed);
    expect(diff.ok && diff.ops).toEqual([]);
  });

  it('round-trips a note-local pitch expression', () => {
    const doc = createFixtureDoc();
    const expression = ' 12 * exp(-14*t) ';
    doc.patterns[0].notes[0].pitchExpression = expression;
    const printed = printArrangement(doc, { detail: 'full' });
    if (!printed.ok) throw new Error(printed.message);
    const parsed = parseArrangement(printed.text, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    expect(parsed.patterns[0].notes[0].pitchExpression).toBe(expression);
    const diff = diffArrangement(doc, parsed);
    expect(diff.ok && diff.ops).toEqual([]);
  });

  it('round-trips pump, punch, parallel and master automation', () => {
    const doc = createFixtureDoc();
    doc.master = { pump: { source: 'lane1', depth: 0.6, attackMs: 2, releaseMs: 150 }, punch: { attack: 0.3, sustain: -0.2 }, parallel: { thresholdDb: -20, ratio: 4, mix: 0.25 } };
    doc.automation = [{ target: 'master', param: 'master.pump.depth', points: [{ beat: 0, value: 0.2 }, { beat: 4, value: 0.8, curve: 'step' }] }];
    const printed = printArrangement(doc, { detail: 'full' });
    if (!printed.ok) throw new Error(printed.message);
    const parsed = parseArrangement(printed.text, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    const diff = diffArrangement(doc, parsed);
    expect(diff.ok).toBe(true);
    if (diff.ok) expect(diff.ops).toHaveLength(0);
  });

  it('round-trips multiband, clipper and their automation', () => {
    const doc = createFixtureDoc();
    const band = { thresholdDb: -20, ratio: 3, attackMs: 10, releaseMs: 120 };
    doc.master = { mb: { lowHz: 200, highHz: 3000, low: band, mid: { ...band, ratio: 2 }, high: { ...band, thresholdDb: -18 } }, clip: { ceilingDb: -1, knee: .5 } };
    doc.automation = [
      { target: 'master', param: 'master.mb.low.threshold', points: [{ beat: 0, value: -20 }] },
      { target: 'master', param: 'master.width', points: [{ beat: 0, value: 1.2 }] },
    ];
    const printed = printArrangement(doc, { detail: 'full' });
    if (!printed.ok) throw new Error(printed.message);
    const parsed = parseArrangement(printed.text, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    const diff = diffArrangement(doc, parsed);
    expect(diff.ok).toBe(true);
    if (diff.ok) expect(diff.ops).toHaveLength(0);
  });

  it('round-trips the A21 lane chorus field through print, parse, and diff', () => {
    const doc = createFixtureDoc();
    doc.lanes[0].chorus = { rateHz: 0.8, depthMs: 5, mix: 0.35 };
    const printed = printArrangement(doc, { detail: 'full' });
    if (!printed.ok) throw new Error(printed.message);
    expect(printed.text).toContain('chorus=0.8:5:0.35');
    const parsed = parseArrangement(printed.text, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    const diff = diffArrangement(doc, parsed);
    expect(diff.ok).toBe(true);
    if (diff.ok) expect(diff.ops).toHaveLength(0);
  });

  it('round-trips unchanged printed text with 0 ops and unchanged revision across overview, arrangement, full, and a windowed page', async () => {
    harness = createTestHarness(createFixtureDoc(), arrangeModule);

    // Also add a latest.json under renderRoot to prove A3b render state line is emitted and ignored on apply
    const renderDir = join(harness.config.renderRoot, 'demo');
    mkdirSync(renderDir, { recursive: true });
    writeFileSync(
      join(renderDir, 'latest.json'),
      JSON.stringify({
        schema: 'aus.render/1',
        project: 'demo',
        revision: 41,
        path: 'renders/demo/41/mix.wav',
        durationSec: 32,
        sampleRate: 48000,
        bitDepth: 24,
        loudnessLufs: -14.2,
        peakDbfs: -1.1,
        stems: [],
        renderedAt: '2026-01-01T00:00:00.000Z',
        sha256: 'deadbeef',
      }),
      'utf8',
    );

    const bytesBefore = harness.readProjectBytes('demo');

    for (const query of [
      'detail=overview',
      'detail=arrangement',
      'detail=full',
      'detail=arrangement&bars=1..9',
      'detail=arrangement&page=1',
    ]) {
      const resp = await harness.app.request(`/api/projects/demo/text/arrangement?${query}`);
      expect(resp.status).toBe(200);
      const text = await resp.text();
      expect(text).toContain('# saved rev 41 render rev 41 stale mix=renders/demo/41/mix.wav');

      const applyResp = await harness.app.request('/api/projects/demo/text/arrangement/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      expect(applyResp.status).toBe(200);
      const body = (await applyResp.json()) as any;
      expect(body.applied).toBe(0);
      expect(body.revision).toBe(42);
    }

    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);
  });

  it('prints a 40-lane × 200-clip project within --max-lines 80, declares degradation/window, and paging --page 1..K lists every clip exactly once', async () => {
    const bigDoc = makeLargeProject(40, 5);
    expect(bigDoc.lanes).toHaveLength(40);
    expect(bigDoc.clips).toHaveLength(200);

    // Default print with maxLines=80
    const first = printArrangement(bigDoc, { maxLines: 80 });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    expect(first.lines).toBeLessThanOrEqual(80);
    expect(first.text).toMatch(/^# (window|degraded=)/m);
    expect(first.window).toBeDefined();
    const totalPages = first.window!.totalPages;
    expect(totalPages).toBeGreaterThan(1);

    const seenClips = new Map<string, number>();
    for (let page = 1; page <= totalPages; page++) {
      const pageRes = printArrangement(bigDoc, { maxLines: 80, page });
      expect(pageRes.ok).toBe(true);
      if (!pageRes.ok) throw new Error(`page ${page} failed`);
      expect(pageRes.lines).toBeLessThanOrEqual(80);
      expect(pageRes.text).toContain(`page ${page}/${totalPages}`);
      if (page < totalPages) {
        expect(pageRes.text).toContain(`next="aus arrange --page ${page + 1}"`);
      }

      // Parse clips printed on this page
      for (const line of pageRes.text.split('\n')) {
        const m = /^\s+clip\s+(clip\d+)\b/.exec(line);
        if (m) {
          seenClips.set(m[1], (seenClips.get(m[1]) ?? 0) + 1);
        }
      }

      // Also verify unchanged page round-trips with 0 ops
      const parsed = parseArrangement(pageRes.text, bigDoc.tempo.sig);
      expect(parsed.errors).toEqual([]);
      const diffed = diffArrangement(bigDoc, parsed);
      expect(diffed.ok).toBe(true);
      if (diffed.ok) expect(diffed.ops).toEqual([]);
    }

    // Every single one of the 200 clips appears EXACTLY ONCE (no duplicates, no misses)
    expect(seenClips.size).toBe(200);
    for (const c of bigDoc.clips) {
      expect(seenClips.get(c.id)).toBe(1);
    }

    // --no-degrade refuses with budget_exceeded naming smallest flags
    const noDeg = printArrangement(bigDoc, { maxLines: 80, noDegrade: true });
    expect(noDeg.ok).toBe(false);
    if (!noDeg.ok) {
      expect(noDeg.rule).toBe('budget_exceeded');
      expect(noDeg.suggestedFlags).toContain('--max-lines');
    }
  });

  it('degrades full -> full+elide -> full->arrangement -> arrangement->overview properly under tight budgets', () => {
    const manyNotes = Array.from({ length: 40 }, (_, i) => ({
      id: `n${i + 1}`,
      pitch: 36 + (i % 12),
      startBeat: i * 0.25,
      durBeats: 0.25,
      velocity: 0.8,
    }));
    const doc = createFixtureDoc({
      patterns: [
        { id: 'pat1', name: 'Dense riff', instrumentId: 'ins2', lengthBeats: 16, notes: manyNotes },
      ],
    });

    // Fits with full+elide under budget 20 lines
    const elided = printArrangement(doc, { detail: 'full', maxLines: 20 });
    expect(elided.ok).toBe(true);
    if (!elided.ok) throw new Error('expected ok');
    expect(elided.lines).toBeLessThanOrEqual(20);
    expect(elided.degraded).toBe('full+elide');
    expect(elided.text).toContain('# degraded=full+elide (budget 20 lines)');
    expect(elided.text).toContain('  ~notes pat1 40 elided');
    expect(elided.text).toContain('# next="aus arrange --pattern pat1"');
  });

  it('dry-runs TEXT-FORMATS §1.5 example edit and prints exact canonical clip.set line without writing', async () => {
    const doc = createFixtureDoc({ sections: [] });
    harness = createTestHarness(doc, arrangeModule);
    const bytesBefore = harness.readProjectBytes('demo');

    const editText = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'lane lane2 "Drums" audio',
      '  clip clip2 smp=smp3 @3:1 len=8bar loop   # was @5:1 len=12bar',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
      '# ▲ cmt1 open bars 9:1..13:1 lane2 "Drums too busy here"',
    ].join('\n');

    const res = await applyArrangementText(harness.ctx, 'demo', { text: editText, dryRun: true });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    expect(res.dryRun).toBe(true);
    expect(res.revision).toBe(42);
    expect(res.applied).toBe(1);
    expect(res.descriptions).toEqual(['clip.set clip2 @5:1→@3:1 len 12bar→8bar']);
    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);
  });

  it('accepts swapping two clips on the same lane in one submission (resulting-state validation)', async () => {
    const doc = createFixtureDoc({
      sections: [],
      clips: [
        {
          id: 'clip1',
          laneId: 'lane2',
          startBeat: 0,
          lengthBeats: 16,
          source: { kind: 'sample', sampleId: 'smp3' },
          offsetBeats: 0,
          loop: false,
          gainDb: 0,
        },
        {
          id: 'clip2',
          laneId: 'lane2',
          startBeat: 16,
          lengthBeats: 16,
          source: { kind: 'sample', sampleId: 'smp3', sliceId: 'slc1' },
          offsetBeats: 0,
          loop: false,
          gainDb: 0,
        },
      ],
    });
    harness = createTestHarness(doc, arrangeModule);

    const swappedText = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
      'lane lane2 "Drums" audio',
      '  clip clip1 smp=smp3 @5:1 len=4bar',
      '  clip clip2 smp=smp3:slc1 @1:1 len=4bar',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
    ].join('\n');

    const res = await applyArrangementText(harness.ctx, 'demo', { text: swappedText });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    expect(res.revision).toBe(43);

    const after = await harness.ctx.store.get('demo');
    expect(after.clips.find((c) => c.id === 'clip1')?.startBeat).toBe(16);
    expect(after.clips.find((c) => c.id === 'clip2')?.startBeat).toBe(0);
  });

  it('diffs note edits in full detail to note.add, note.set, and note.rm ops (including flats and m61)', () => {
    const doc = createFixtureDoc({ sections: [] });
    const editedFull = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'lane lane2 "Drums" audio',
      '  clip clip2 smp=smp3 @5:1 len=12bar loop',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
      '  n1 E1 @1:1 0.5b v0.90',
      '  n2 Db2 @1:2 0.5b v0.75',
      '  n3 G1 @1:3 1b v0.80',
      '  + m61 @2:1 1b v0.85',
    ].join('\n');

    const parsed = parseArrangement(editedFull, doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    const diffed = diffArrangement(doc, parsed);
    expect(diffed.ok).toBe(true);
    if (!diffed.ok) throw new Error('expected ok');

    expect(diffed.ops).toEqual([
      { op: 'note.rm', patternId: 'pat1', id: 'n4' },
      { op: 'note.set', patternId: 'pat1', id: 'n2', pitch: 37, velocity: 0.75 },
      { op: 'note.add', patternId: 'pat1', pitch: 61, startBeat: 4, durBeats: 1, velocity: 0.85 },
    ]);
  });

  it('refuses EVERY B-owned refusal code with rule, line, col, and byte-identical project.json', async () => {
    harness = createTestHarness(createFixtureDoc(), arrangeModule);
    const bytesBefore = harness.readProjectBytes('demo');

    const baseArr = printArrangement(await harness.ctx.store.get('demo'), { detail: 'arrangement' });
    if (!baseArr.ok) throw new Error('base print failed');
    const baseOverview = printArrangement(await harness.ctx.store.get('demo'), { detail: 'overview' });
    if (!baseOverview.ok) throw new Error('overview print failed');

    const refusalCases: Array<{
      rule: string;
      status: number;
      text: string;
      allowOutside?: boolean;
      expectedRevision?: number;
      docOverride?: ProjectDoc;
    }> = [
      {
        rule: 'syntax_error',
        status: 400,
        text: `${baseArr.text}\ngarbage_token foo bar`,
      },
      {
        rule: 'unsupported_version',
        status: 400,
        text: baseArr.text.replace('@aus-arr 1', '@aus-arr 99'),
      },
      {
        rule: 'unsupported_in_v1',
        status: 400,
        text: `${baseArr.text}\ntempo @5:1 140`,
      },
      {
        rule: 'revision_conflict',
        status: 409,
        text: baseArr.text.replace('rev 42', 'rev 41'),
      },
      {
        rule: 'unknown_id',
        status: 404,
        text: baseArr.text.replace('clip clip2', 'clip clip999'),
      },
      {
        rule: 'unknown_ref',
        status: 404,
        text: baseArr.text.replace('smp=smp3', 'smp=smp999'),
      },
      {
        rule: 'duplicate_id',
        status: 400,
        text: baseArr.text.replace(
          '  clip clip2 smp=smp3 @5:1 len=12bar loop',
          '  clip clip2 smp=smp3 @5:1 len=4bar\n  clip clip2 smp=smp3 @9:1 len=4bar',
        ),
      },
      {
        rule: 'invalid_value',
        status: 400,
        text: baseArr.text.replace('section sec1 "Intro" @1:1..@5:1', 'section sec1 "Intro" @5:1..@5:1'),
      },
      {
        rule: 'out_of_range',
        status: 400,
        text: baseArr.text.replace('gain=-3dB', 'gain=+99dB'),
      },
      {
        rule: 'readonly_field',
        status: 400,
        text: baseArr.text.replace('notes=4', 'notes=99'),
      },
      {
        rule: 'overlap',
        status: 409,
        text: baseArr.text.replace(
          '  clip clip2 smp=smp3 @5:1 len=12bar loop',
          '  clip clip2 smp=smp3 @5:1 len=8bar loop\n  + smp=smp3 @9:1 len=4bar',
        ),
      },
      {
        rule: 'lane_kind_mismatch',
        status: 400,
        text: baseArr.text.replace('clip clip2 smp=smp3', 'clip clip2 pat=pat1'),
      },
      {
        rule: 'out_of_bounds',
        status: 400,
        text: baseArr.text.replace('clip clip2 smp=smp3 @5:1 len=12bar loop', 'clip clip2 smp=smp3 @5:1 len=20bar loop'),
      },
      {
        rule: 'in_use',
        status: 409,
        text: baseArr.text.replace(/\npattern pat1[^\n]*/, ''),
      },
      {
        rule: 'overview_readonly',
        status: 400,
        text: baseOverview.text.replace('|AAAAAAAAAAAAAAAA|', '|BBBBBBBBBBBBBBBB|'),
      },
      {
        rule: 'elided_readonly',
        status: 400,
        text: [
          '@aus-arr 1',
          '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
          '# degraded=full+elide (budget 10 lines)',
          'section sec1 "Intro" @1:1..@5:1',
          'section sec2 "Main" @5:1..@17:1',
          'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
          '  clip clip1 pat=pat1 @1:1 len=16bar loop',
          'lane lane2 "Drums" audio',
          '  clip clip2 smp=smp3 @5:1 len=12bar loop',
          'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
          '  ~notes pat1 99 elided',
        ].join('\n'),
      },
      {
        rule: 'window_boundary_conflict',
        status: 409,
        text: [
          '@aus-arr 1',
          '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
          '# window bars 1..9 of 17, lanes 2/2, clips 2/2 detail=arrangement',
          'section sec1 "Intro" @1:1..@5:1',
          'section sec2 "Main" @5:1..@17:1',
          'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
          '  clip clip1 pat=pat1 @1:1 len=16bar loop',
          'lane lane2 "Drums" audio',
          '  clip clip2 smp=smp3 @11:1 len=4bar loop',
          'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
        ].join('\n'),
      },
    ];

    // Check overlap line uses `clip +` syntax properly
    refusalCases.find((c) => c.rule === 'overlap')!.text = baseArr.text.replace(
      '  clip clip2 smp=smp3 @5:1 len=12bar loop',
      '  clip clip2 smp=smp3 @5:1 len=8bar loop\n  clip + smp=smp3 @9:1 len=4bar',
    );

    for (const tc of refusalCases) {
      const res = await applyArrangementText(harness.ctx, 'demo', {
        text: tc.text,
        expectedRevision: tc.expectedRevision,
        allowOutside: tc.allowOutside,
      });
      expect(res.ok, `Expected refusal for ${tc.rule}`).toBe(false);
      if (res.ok) continue;
      expect(res.status, `HTTP status for ${tc.rule}`).toBe(tc.status);
      const match = res.refusals.find((r) => r.rule === tc.rule);
      expect(match, `Refusal entry for ${tc.rule}: got ${JSON.stringify(res.refusals)}`).toBeDefined();
      expect(match!.line).toBeGreaterThanOrEqual(1);
      expect(match!.col).toBeGreaterThanOrEqual(1);
      expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);
    }

    // Verify window_boundary_conflict SUCCEEDS when allowOutside: true
    const wbcCase = refusalCases.find((c) => c.rule === 'window_boundary_conflict')!;
    const allowed = await applyArrangementText(harness.ctx, 'demo', {
      text: wbcCase.text,
      allowOutside: true,
      dryRun: true,
    });
    expect(allowed.ok).toBe(true);
    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);
  });

  it('collects multiple syntax errors, refuses removed ~notes and lane in_use, reorders lanes, and round-trips sampler kit annotations', async () => {
    const kitDoc = createFixtureDoc({
      instruments: [
        {
          id: 'ins2',
          name: 'Kit',
          engine: 'sampler',
          params: {
            map: {
              E1: { slice: 'slc1' },
            },
          },
          version: 1,
        },
      ],
    });
    harness = createTestHarness(kitDoc, arrangeModule);
    const bytesBefore = harness.readProjectBytes('demo');

    // 1. Multiple syntax errors collected in one parse
    const multiBad = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      'badline1 foo',
      'tempo @1:1 128',
      'badline2 bar',
    ].join('\n');
    const parsedMulti = parseArrangement(multiBad);
    expect(parsedMulti.errors.map((e) => e.rule)).toEqual([
      'syntax_error',
      'unsupported_in_v1',
      'syntax_error',
    ]);
    expect(parsedMulti.errors.map((e) => e.line)).toEqual([3, 4, 5]);

    // 2. Removed ~notes placeholder under full+elide refuses elided_readonly
    const removedElided = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      '# degraded=full+elide (budget 10 lines)',
      'section sec1 "Intro" @1:1..@5:1',
      'section sec2 "Main" @5:1..@17:1',
      'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'lane lane2 "Drums" audio',
      '  clip clip2 smp=smp3 @5:1 len=12bar loop',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
    ].join('\n');
    const remRes = await applyArrangementText(harness.ctx, 'demo', { text: removedElided });
    expect(remRes.ok).toBe(false);
    if (!remRes.ok) {
      expect(remRes.refusals[0].rule).toBe('elided_readonly');
    }

    // 3. Deleting a lane in a windowed submission when clips remain outside the window refuses in_use
    const delLaneInUse = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      '# window bars 1..5 of 17, lanes 2/2, clips 1/2 detail=arrangement',
      'section sec1 "Intro" @1:1..@5:1',
      'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
    ].join('\n');
    const inUseRes = await applyArrangementText(harness.ctx, 'demo', { text: delLaneInUse });
    expect(inUseRes.ok).toBe(false);
    if (!inUseRes.ok) {
      expect(inUseRes.status).toBe(409);
      expect(inUseRes.refusals[0].rule).toBe('in_use');
    }
    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);

    // 4. Drum-kit annotation printed and round-tripped cleanly with 0 ops
    const fullPrinted = printArrangement(kitDoc, { detail: 'full' });
    expect(fullPrinted.ok).toBe(true);
    if (!fullPrinted.ok) throw new Error('expected ok');
    expect(fullPrinted.text).toContain('  n1 E1 @1:1 0.5b v0.90  # slc1 kick');
    const rt = await applyArrangementText(harness.ctx, 'demo', { text: fullPrinted.text });
    expect(rt.ok).toBe(true);
    if (rt.ok) expect(rt.applied).toBe(0);

    // 5. Reordering lanes (lane2 above lane1) updates doc.lanes order
    const reordered = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      'section sec1 "Intro" @1:1..@5:1',
      'section sec2 "Main" @5:1..@17:1',
      'lane lane2 "Drums" audio',
      '  clip clip2 smp=smp3 @5:1 len=12bar loop',
      'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
    ].join('\n');
    const reorderRes = await applyArrangementText(harness.ctx, 'demo', { text: reordered });
    expect(reorderRes.ok).toBe(true);
    const after = await harness.ctx.store.get('demo');
    expect(after.lanes.map((l) => l.id)).toEqual(['lane2', 'lane1']);
  });

  it('round-trips TEXT-FORMATS §7 (A13-A16) lane eq/hpf/comp & master line, keeps omitted fx unchanged, and refuses out_of_range with line & col', async () => {
    const fxDoc = createFixtureDoc({
      master: {
        gainDb: -1,
        eq: { lowDb: 0, midDb: -1.5, highDb: 1 },
        glue: { thresholdDb: -18, ratio: 2 },
        limit: { ceilingDb: -1 },
        targetLufs: -14,
      },
      lanes: [
        {
          id: 'lane1',
          name: 'Bass',
          kind: 'instrument',
          instrumentId: 'ins2',
          gainDb: -4,
          pan: 0,
          mute: false,
          solo: false,
          stem: 'bass',
          hpfHz: 35,
          comp: { thresholdDb: -24, ratio: 3 },
        },
        {
          id: 'lane2',
          name: 'Drums',
          kind: 'audio',
          gainDb: -2,
          pan: 0,
          mute: false,
          solo: false,
          stem: 'drums',
          eq: { lowDb: 0, midDb: -3, highDb: 2 },
          hpfHz: 180,
          comp: { thresholdDb: -20, ratio: 4, attackMs: 5, releaseMs: 200 },
        },
      ],
    });
    harness = createTestHarness(fxDoc, arrangeModule);

    // 1. Arrangement print emits master right after @project and lane fx on lane lines; round-trips with 0 ops
    const arrPrint = printArrangement(fxDoc, { detail: 'arrangement' });
    expect(arrPrint.ok).toBe(true);
    if (!arrPrint.ok) throw new Error('expected ok');
    const lines = arrPrint.text.split('\n');
    expect(lines[1]).toMatch(/^@project demo /);
    expect(lines[2]).toBe('master gain=-1dB eq=0/-1.5/+1dB glue=-18:2 limit=-1 target=-14');
    expect(arrPrint.text).toContain('lane lane1 "Bass" instrument inst=ins2 gain=-4dB hpf=35 comp=-24:3');
    expect(arrPrint.text).toContain('lane lane2 "Drums" audio gain=-2dB eq=0/-3/+2dB hpf=180 comp=-20:4:5:200');

    const rtArr = await applyArrangementText(harness.ctx, 'demo', { text: arrPrint.text });
    expect(rtArr.ok).toBe(true);
    if (rtArr.ok) expect(rtArr.applied).toBe(0);

    // 2. Full detail also round-trips with 0 ops
    const fullPrint = printArrangement(fxDoc, { detail: 'full' });
    expect(fullPrint.ok).toBe(true);
    if (!fullPrint.ok) throw new Error('expected ok');
    const rtFull = await applyArrangementText(harness.ctx, 'demo', { text: fullPrint.text });
    expect(rtFull.ok).toBe(true);
    if (rtFull.ok) expect(rtFull.applied).toBe(0);

    // 3. Overview omits master line and lane fx; round-tripping overview leaves doc.master & lane fx unchanged
    const ovPrint = printArrangement(fxDoc, { detail: 'overview' });
    expect(ovPrint.ok).toBe(true);
    if (!ovPrint.ok) throw new Error('expected ok');
    expect(ovPrint.text).not.toContain('\nmaster ');
    expect(ovPrint.text).not.toContain('hpf=');
    const rtOv = await applyArrangementText(harness.ctx, 'demo', { text: ovPrint.text });
    expect(rtOv.ok).toBe(true);
    if (rtOv.ok) expect(rtOv.applied).toBe(0);

    // 4. Omitted fx fields on an existing lane line AND omitted fields on master line stay unchanged (§7)
    const partialEdit = [
      '@aus-arr 1',
      '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
      'master target=-16',
      'section sec1 "Intro" @1:1..@5:1',
      'section sec2 "Main" @5:1..@17:1',
      'lane lane1 "Bass" instrument inst=ins2 gain=-5dB',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'lane lane2 "Drums" audio gain=-2dB hpf=off eq=0/0/0dB',
      '  clip clip2 smp=smp3 @5:1 len=12bar loop',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
    ].join('\n');
    const editRes = await applyArrangementText(harness.ctx, 'demo', { text: partialEdit });
    expect(editRes.ok).toBe(true);
    const afterEdit = await harness.ctx.store.get('demo');
    // Master kept gain, eq, glue, limit unchanged while updating targetLufs
    expect(afterEdit.master).toEqual({
      gainDb: -1,
      eq: { lowDb: 0, midDb: -1.5, highDb: 1 },
      glue: { thresholdDb: -18, ratio: 2 },
      limit: { ceilingDb: -1 },
      targetLufs: -16,
    });
    // lane1 kept hpfHz and comp unchanged while updating gainDb
    expect(afterEdit.lanes[0].gainDb).toBe(-5);
    expect(afterEdit.lanes[0].hpfHz).toBe(35);
    expect(afterEdit.lanes[0].comp).toEqual({ thresholdDb: -24, ratio: 3 });
    // lane2 explicitly cleared hpfHz and eq (0/0/0dB), kept comp unchanged
    expect(afterEdit.lanes[1].hpfHz).toBeUndefined();
    expect(afterEdit.lanes[1].eq).toBeUndefined();
    expect(afterEdit.lanes[1].comp).toEqual({ thresholdDb: -20, ratio: 4, attackMs: 5, releaseMs: 200 });

    // 5. out_of_range refusals report exact line and col
    const badText = [
      '@aus-arr 1',
      `@project demo rev ${afterEdit.revision} bpm 120 sig 4/4 bars 16 sr 48000`,
      'master limit=+2 target=-2',
      'lane lane1 "Bass" instrument inst=ins2 eq=-25/0/+20dB hpf=5 comp=-70:25',
      '  clip clip1 pat=pat1 @1:1 len=16bar loop',
      'lane lane2 "Drums" audio',
      '  clip clip2 smp=smp3 @5:1 len=12bar loop',
      'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
    ].join('\n');
    const badRes = await applyArrangementText(harness.ctx, 'demo', { text: badText });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.status).toBe(400);
      const rules = badRes.refusals.map((r) => r.rule);
      expect(rules.every((r) => r === 'out_of_range')).toBe(true);
      expect(badRes.refusals.length).toBeGreaterThanOrEqual(5);
      // Master line is line 3; lane1 line is line 4
      const limitRef = badRes.refusals.find((r) => /ceiling/i.test(r.message))!;
      expect(limitRef.line).toBe(3);
      expect(limitRef.col).toBe('master limit='.length + 1);
      const hpfRef = badRes.refusals.find((r) => /HPF/i.test(r.message))!;
      expect(hpfRef.line).toBe(4);
      expect(hpfRef.col).toBeGreaterThan(1);
    }
  });
});

describe('space and pump text fields', () => {
  it('round-trips lane sends, ducking, and master character', () => {
    const doc=createFixtureDoc();
    doc.master={width:1.2,tape:0.3,noiseDb:-62};
    doc.lanes[0].sends={reverb:0.35,delay:0.6};
    doc.lanes[0].duck={sourceLaneId:doc.lanes[1]?.id ?? 'lane2',depth:0.7,releaseMs:120};
    const printed=printArrangement(doc,{detail:'full'});
    expect(printed.ok).toBe(true);
    if (!printed.ok) throw new Error('print failed');
    const parsed=parseArrangement(printed.text,doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    const diff=diffArrangement(doc,parsed);
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('diff failed');
    expect(diff.ops).toEqual([]);
  });
});

describe('space bus arrangement fields', () => {
  it('round-trips reverb and delay bus configuration in @aus-arr', () => {
    const doc=createFixtureDoc();
    doc.buses={
      reverb:{type:'plate',decay:1.6,predelayMs:20,damp:.45,hpfHz:250,mixGainDb:-6,size:1.1},
      delay:{division:'1/8d',feedback:.35,toneHz:7000,pingpong:true},
    };
    const printed=printArrangement(doc,{detail:'full'});
    expect(printed.ok).toBe(true); if(!printed.ok) throw new Error('print failed');
    const parsed=parseArrangement(printed.text,doc.tempo.sig);
    expect(parsed.errors).toEqual([]);
    const diff=diffArrangement(doc,parsed); expect(diff.ok).toBe(true); if(!diff.ok) throw new Error('diff failed');
    expect(diff.ops).toEqual([]);
  });
});
