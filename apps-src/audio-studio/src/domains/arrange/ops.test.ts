import { afterEach, describe, expect, it } from 'vitest';
import { executeOpsBatch, executeUndo } from '../../../server/ops-engine';
import { arrangeOps, assignLaneStem } from './ops';
import { createFixtureDoc, createTestHarness, OpRefusalError, type TestHarness } from './test-helpers';

describe('arrange ops', () => {
  let harness: TestHarness | null = null;

  afterEach(() => {
    harness?.cleanup();
    harness = null;
  });

  it('persists expression automation and rejects unsafe expressions', async () => {
    harness = createTestHarness();
    const actor = { kind: 'agent' as const };
    const expression = ' sin(beat) * 0.5 ';
    const points = [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression', expression }];
    const result = await harness.ctx.store.applyOps('demo', { expectedRevision: 42, actor, ops: [{ op: 'auto.set', target: 'lane1', param: 'pan', points }] });
    const saved = await harness.ctx.store.get('demo');
    expect(saved.automation?.[0].points[1].expression).toBe(expression);
    const bytes = harness.readProjectBytes('demo');
    await expect(harness.ctx.store.applyOps('demo', {
      expectedRevision: result.revision, actor,
      ops: [{ op: 'auto.set', target: 'lane1', param: 'pan', points: [points[0], { ...points[1], expression: 'globalThis.process' }] }],
    })).rejects.toMatchObject({ status: 400, body: { refusals: [expect.objectContaining({ rule: 'invalid_value' })] } });
    expect(harness.readProjectBytes('demo')).toEqual(bytes);
  });

  it('assigns lane stems per CONTRACT §7.2 and keeps stem on rename', async () => {
    harness = createTestHarness(createFixtureDoc({ lanes: [], clips: [] }));
    const actor = { kind: 'agent' as const, label: 'test' };

    const r1 = await harness.ctx.store.applyOps('demo', {
      expectedRevision: 42,
      actor,
      ops: [{ op: 'lane.add', name: 'Lead Vox', kind: 'audio' }],
    });
    const doc1 = await harness.ctx.store.get('demo');
    expect(doc1.lanes[0].stem).toBe('lead-vox');

    const r2 = await harness.ctx.store.applyOps('demo', {
      expectedRevision: r1.revision,
      actor,
      ops: [{ op: 'lane.add', name: 'Lead Vox', kind: 'audio' }],
    });
    const doc2 = await harness.ctx.store.get('demo');
    expect(doc2.lanes[1].stem).toBe('lead-vox-2');

    // Renaming keeps the stem
    const lane1Id = doc2.lanes[0].id;
    await harness.ctx.store.applyOps('demo', {
      expectedRevision: r2.revision,
      actor,
      ops: [{ op: 'lane.set', id: lane1Id, name: 'Backing Harmony' }],
    });
    const doc3 = await harness.ctx.store.get('demo');
    expect(doc3.lanes[0].name).toBe('Backing Harmony');
    expect(doc3.lanes[0].stem).toBe('lead-vox');

    // Empty slug falls back to lane-<n>
    expect(assignLaneStem('!!!', [], 'lane7')).toBe('lane-7');
    expect(assignLaneStem('Lead Vox', ['lead-vox', 'lead-vox-2'], 'lane9')).toBe('lead-vox-3');
  });

  it('validates section.add / set / rm', async () => {
    harness = createTestHarness();
    const actor = { kind: 'agent' as const };

    const res = await harness.ctx.store.applyOps('demo', {
      expectedRevision: 42,
      actor,
      ops: [{ op: 'section.add', name: 'Outro', startBeat: 48, endBeat: 64 }],
    });
    let doc = await harness.ctx.store.get('demo');
    expect(doc.sections.map((s) => s.name)).toContain('Outro');

    const bytesBefore = harness.readProjectBytes('demo');
    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: res.revision,
        actor,
        ops: [{ op: 'section.add', name: 'Bad', startBeat: 16, endBeat: 16 }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { refusals: [expect.objectContaining({ rule: 'invalid_value' })] },
    });
    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);

    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: res.revision,
        actor,
        ops: [{ op: 'section.add', name: 'TooFar', startBeat: 48, endBeat: 80 }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { refusals: [expect.objectContaining({ rule: 'out_of_bounds' })] },
    });
    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);

    await harness.ctx.store.applyOps('demo', {
      expectedRevision: res.revision,
      actor,
      ops: [
        { op: 'section.set', id: 'sec1', name: 'Cold Intro', startBeat: 0, endBeat: 8 },
        { op: 'section.rm', id: 'sec2' },
      ],
    });
    doc = await harness.ctx.store.get('demo');
    expect(doc.sections.find((s) => s.id === 'sec1')?.name).toBe('Cold Intro');
    expect(doc.sections.find((s) => s.id === 'sec2')).toBeUndefined();
  });

  it('removes all sections and a lane clip range in one revision each', async () => {
    harness = createTestHarness();
    const actor = { kind: 'agent' as const };
    const sectionResult = await harness.ctx.store.applyOps('demo', {
      expectedRevision: 42,
      actor,
      ops: [{ op: 'section.rm', all: true }],
    });
    expect(sectionResult.revision).toBe(43);
    expect((await harness.ctx.store.get('demo')).sections).toEqual([]);

    const clipResult = await harness.ctx.store.applyOps('demo', {
      expectedRevision: 43,
      actor,
      ops: [{ op: 'clip.rm', laneId: 'lane1', all: true }],
    });
    expect(clipResult.revision).toBe(44);
    expect((await harness.ctx.store.get('demo')).clips.filter((clip) => clip.laneId === 'lane1')).toEqual([]);
  });

  it('validates clip lane_kind_mismatch, overlap, out_of_bounds, unknown_ref and lane.rm in_use', async () => {
    harness = createTestHarness();
    const actor = { kind: 'agent' as const };
    const bytesBefore = harness.readProjectBytes('demo');

    // lane_kind_mismatch: sample on instrument lane
    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: 42,
        actor,
        ops: [
          {
            op: 'clip.add',
            laneId: 'lane1',
            startBeat: 0,
            lengthBeats: 4,
            source: { kind: 'sample', sampleId: 'smp3' },
          },
        ],
      }),
    ).rejects.toMatchObject({
      body: { refusals: [expect.objectContaining({ rule: 'lane_kind_mismatch' })] },
    });

    // overlap: clip2 occupies 16..64 on lane2
    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: 42,
        actor,
        ops: [
          {
            op: 'clip.add',
            laneId: 'lane2',
            startBeat: 8,
            lengthBeats: 16,
            source: { kind: 'sample', sampleId: 'smp3' },
          },
        ],
      }),
    ).rejects.toMatchObject({
      body: { refusals: [expect.objectContaining({ rule: 'overlap' })] },
    });

    // out_of_bounds: project is 16 bars = 64 beats
    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: 42,
        actor,
        ops: [
          {
            op: 'clip.set',
            id: 'clip2',
            startBeat: 32,
            lengthBeats: 40,
          },
        ],
      }),
    ).rejects.toMatchObject({
      body: { refusals: [expect.objectContaining({ rule: 'out_of_bounds' })] },
    });

    // unknown_ref: unknown pattern
    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: 42,
        actor,
        ops: [
          {
            op: 'clip.set',
            id: 'clip1',
            source: { kind: 'pattern', patternId: 'pat999' },
          },
        ],
      }),
    ).rejects.toMatchObject({
      body: { refusals: [expect.objectContaining({ rule: 'unknown_ref' })] },
    });

    // lane.rm refuses in_use while clips remain
    await expect(
      harness.ctx.store.applyOps('demo', {
        expectedRevision: 42,
        actor,
        ops: [{ op: 'lane.rm', id: 'lane2' }],
      }),
    ).rejects.toMatchObject({
      body: { refusals: [expect.objectContaining({ rule: 'in_use' })] },
    });

    // project.json must be byte-identical after all refusals
    expect(harness.readProjectBytes('demo')).toEqual(bytesBefore);
  });

  it('allows swapping two clips on one lane via atomic clip.set items', async () => {
    const doc = createFixtureDoc({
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
    harness = createTestHarness(doc);
    await harness.ctx.store.applyOps('demo', {
      expectedRevision: 42,
      actor: { kind: 'agent' },
      ops: [
        {
          op: 'clip.set',
          items: [
            { id: 'clip1', startBeat: 16 },
            { id: 'clip2', startBeat: 0 },
          ],
        },
      ],
    });
    const after = await harness.ctx.store.get('demo');
    expect(after.clips.find((c) => c.id === 'clip1')?.startBeat).toBe(16);
    expect(after.clips.find((c) => c.id === 'clip2')?.startBeat).toBe(0);
  });

  it('persists an app-wide UI area question with element metadata', async () => {
    harness = createTestHarness();
    const selection = { kind: 'ui_region', left: 12, top: 20, width: 140, height: 90 } as const;
    const context = { project: 'demo', revision: 42, area: selection, uiElements: [{ agentId: 'library', role: 'button', name: 'Add sample' }] };
    const result = await harness.ctx.store.applyOps('demo', {
      expectedRevision: 42, actor: { kind: 'owner' },
      ops: [{ op: 'ask.add', question: 'Where is this?', selection, context, capturedStill: null }],
    });
    const saved = (await harness.ctx.store.getAsks('demo')).find((ask) => result.diff.added.includes(ask.id));
    expect(saved).toMatchObject({ question: 'Where is this?', selection, context });
  });

  it('allows owner to call ask.* ops and blocks owner from lane.add', async () => {
    harness = createTestHarness();
    const owner = { kind: 'owner' as const, label: 'Owner' };

    const r1 = await harness.ctx.store.applyOps('demo', {
      expectedRevision: 42,
      actor: owner,
      ops: [
        {
          op: 'ask.add',
          question: 'Nice groove', context: {}, capturedStill: null,
          selection: { kind: 'clip', clipId: 'clip1' },
        },
      ],
    });
    const cmtId = r1.diff.added.find((id) => id.startsWith('ask'))!;
    expect(cmtId).toBe('ask1');

    const reply = await harness.ctx.store.applyOps('demo', {
      expectedRevision: r1.revision,
      actor: { kind: 'agent', label: 'Agent' },
      ops: [{ op: 'ask.reply', id: cmtId, text: 'Thanks!' }],
    });
    expect((await harness.ctx.store.getAsks('demo')).find((ask) => ask.id === cmtId)?.status).toBe('answered');
    await harness.ctx.store.applyOps('demo', {
      expectedRevision: reply.revision,
      actor: owner,
      ops: [{ op: 'ask.set_status', id: cmtId, status: 'resolved' }],
    });
    const doc = await harness.ctx.store.get('demo');
    const cmt = (await harness.ctx.store.getAsks('demo')).find((c) => c.id === cmtId)!
    expect(cmt.replies).toHaveLength(1);
    expect(cmt.status).toBe('resolved');

    // Owner blocked from lane.add
    try {
      await harness.ctx.store.applyOps('demo', {
        expectedRevision: doc.revision,
        actor: owner,
        ops: [{ op: 'lane.add', name: 'Nope', kind: 'audio' }],
      });
      expect.unreachable('should have thrown 403');
    } catch (err) {
      expect(err).toBeInstanceOf(OpRefusalError);
      expect((err as OpRefusalError).status).toBe(403);
    }
  });

  it('validates lane eq/hpfHz/comp and master.set ops, and tracks apply + undo through server/ops-engine', async () => {
    const handlers = new Map(Object.entries(arrangeOps));
    const actor = { kind: 'agent' as const, label: 'kodaly' };
    const doc0 = createFixtureDoc();

    // 1. master.set applies, bumps revision, marks 'project' updated, and undoes cleanly back to undefined
    const b1 = executeOpsBatch(
      doc0,
      {
        expectedRevision: doc0.revision,
        actor,
        ops: [
          {
            op: 'master.set',
            gainDb: -1,
            eq: { lowDb: 1, midDb: -1.5, highDb: 2 },
            glue: { thresholdDb: -18, ratio: 2.5 },
            limit: { ceilingDb: -1 },
            targetLufs: -14,
          },
        ],
      },
      handlers,
      {},
    );
    expect(b1.changed).toBe(true);
    expect(b1.result.revision).toBe(doc0.revision + 1);
    expect(b1.result.applied).toBe(1);
    expect(b1.result.diff.updated).toContain('project');
    expect(b1.nextDoc.master).toEqual({
      gainDb: -1,
      eq: { lowDb: 1, midDb: -1.5, highDb: 2 },
      glue: { thresholdDb: -18, ratio: 2.5 },
      limit: { ceilingDb: -1 },
      targetLufs: -14,
    });

    // Undo restores master to undefined
    const u1 = executeUndo(b1.nextDoc, [b1.entry!], b1.entry!.entryId, b1.nextDoc.revision, actor);
    expect(u1.nextDoc.master).toBeUndefined();

    // 2. Partial master.set preserves untouched master fields; clearing all fields deletes doc.master
    const b2 = executeOpsBatch(
      b1.nextDoc,
      {
        expectedRevision: b1.nextDoc.revision,
        actor,
        ops: [{ op: 'master.set', targetLufs: -16 }],
      },
      handlers,
      {},
    );
    expect(b2.changed).toBe(true);
    expect(b2.nextDoc.master?.limit).toEqual({ ceilingDb: -1 });
    expect(b2.nextDoc.master?.targetLufs).toBe(-16);

    const bClear = executeOpsBatch(
      b2.nextDoc,
      {
        expectedRevision: b2.nextDoc.revision,
        actor,
        ops: [{ op: 'master.set', gainDb: null, eq: null, glue: null, limit: null, targetLufs: null }],
      },
      handlers,
      {},
    );
    expect(bClear.changed).toBe(true);
    expect(bClear.nextDoc.master).toBeUndefined();

    // 3. FX-only lane.set is counted as changed, tracks lane1 id, and undoes cleanly
    const l1 = executeOpsBatch(
      doc0,
      {
        expectedRevision: doc0.revision,
        actor,
        ops: [
          {
            op: 'lane.set',
            id: 'lane1',
            eq: { lowDb: 0, midDb: -3, highDb: 2 },
            hpfHz: 35,
            comp: { thresholdDb: -24, ratio: 3, attackMs: 10, releaseMs: 120 },
          },
        ],
      },
      handlers,
      {},
    );
    expect(l1.changed).toBe(true);
    expect(l1.result.revision).toBe(doc0.revision + 1);
    expect(l1.result.diff.updated).toEqual(['lane1']);
    expect(l1.nextDoc.lanes[0].hpfHz).toBe(35);
    expect(l1.nextDoc.lanes[0].eq).toEqual({ lowDb: 0, midDb: -3, highDb: 2 });
    expect(l1.nextDoc.lanes[0].comp).toEqual({ thresholdDb: -24, ratio: 3, attackMs: 10, releaseMs: 120 });

    const uLane = executeUndo(l1.nextDoc, [l1.entry!], l1.entry!.entryId, l1.nextDoc.revision, actor);
    expect(uLane.nextDoc.lanes[0].hpfHz).toBeUndefined();
    expect(uLane.nextDoc.lanes[0].eq).toBeUndefined();
    expect(uLane.nextDoc.lanes[0].comp).toBeUndefined();

    // 4. out_of_range refusals for lane FX and master.set
    expect(() =>
      executeOpsBatch(
        doc0,
        { expectedRevision: doc0.revision, actor, ops: [{ op: 'lane.set', id: 'lane1', hpfHz: 1500 }] },
        handlers,
        {},
      ),
    ).toThrow(/20 and 1000/);

    expect(() =>
      executeOpsBatch(
        doc0,
        { expectedRevision: doc0.revision, actor, ops: [{ op: 'master.set', limit: { ceilingDb: 1 } }] },
        handlers,
        {},
      ),
    ).toThrow(/-6 and 0/);

    expect(() =>
      executeOpsBatch(
        doc0,
        { expectedRevision: doc0.revision, actor, ops: [{ op: 'master.set', targetLufs: -3 }] },
        handlers,
        {},
      ),
    ).toThrow(/-30 and -6/);
  });
});
