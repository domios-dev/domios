import { describe, expect, it } from 'vitest';
import type { ProjectDoc } from '../shared/contract';
import {
  clipSourceLabel,
  formatActorName,
  formatBarRange,
  formatBpm,
  formatChangeEntryLabel,
  formatChangeSentence,
  formatChannels,
  formatDb,
  formatDbfs,
  formatDiffSentence,
  formatEngineTitle,
  formatFitMatch,
  formatFitMatchParts,
  formatLength,
  formatLoopChip,
  formatLoudness,
  formatLufs,
  formatMidiNote,
  formatPan,
  formatParamLabel,
  formatParamValue,
  formatPosition,
  formatSampleFormat,
  formatSampleRate,
  itemName,
  laneHueIndex,
  laneHueVars,
  reactionLabel,
  selectionLabel,
  formatUpdatedAgo,
} from './format';

const doc = {
  tempo: { bpm: 120, sig: [4, 4] },
  lanes: [{ id: 'lane1', name: 'Lead bell' }, { id: 'lane2', name: 'Drums' }],
  patterns: [{ id: 'pat1', name: 'Bell motif', notes: [] }],
  instruments: [{ id: 'ins1', name: 'Fitted bell' }],
  samples: [{ id: 'smp2', name: 'Drum loop 120', slices: [{ id: 'slc1', name: 'kick' }] }],
  sections: [],
  clips: [{ id: 'clip1', laneId: 'lane1', startBeat: 0, lengthBeats: 32, source: { kind: 'pattern', patternId: 'pat1' } }],
} as unknown as ProjectDoc;

describe('owner-surface format', () => {
  it('units with true minus and spaces', () => {
    expect(formatDb(-2)).toBe('\u22122\u00a0dB');
    expect(formatDb(0)).toBe('0\u00a0dB');
    expect(formatBpm(120)).toBe('120\u00a0BPM');
    expect(formatSampleRate(48000)).toBe('48\u00a0kHz');
    expect(formatChannels(1)).toBe('Mono');
  });
  it('positions, lengths and end-exclusive ranges read inclusively', () => {
    expect(formatPosition(doc, 0)).toBe('Bar 1');
    expect(formatPosition(doc, 18)).toBe('Bar 5, beat 3');
    expect(formatLength(doc, 32)).toBe('8 bars');
    expect(formatLength(doc, 0)).toBe('0 beats');
    expect(formatLength(doc, 6)).toBe('1 bar 2 beats');
    expect(formatBarRange(doc, 4, 16)).toBe('bars 2\u20134');
    expect(formatBarRange(doc, 16, 20, true)).toBe('Bar 5');
  });
  it('labels sources, selections and items by name, never by id', () => {
    expect(clipSourceLabel(doc, doc.clips[0])).toBe('Bell motif');
    expect(
      clipSourceLabel(doc, {
        id: 'clip2',
        laneId: 'lane2',
        startBeat: 0,
        lengthBeats: 8,
        source: { kind: 'sample', sampleId: 'smp2' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      }),
    ).toBe('Drum loop 120');
    expect(
      clipSourceLabel(doc, {
        id: 'clip3',
        laneId: 'lane2',
        startBeat: 0,
        lengthBeats: 2,
        source: { kind: 'sample', sampleId: 'smp2', sliceId: 'slc1' },
        offsetBeats: 0,
        loop: false,
        gainDb: 0,
      }),
    ).toBe('Drum loop 120 \u00b7 kick');
    expect(selectionLabel(doc, { kind: 'clip', clipId: 'clip1' })).toBe('Bell motif \u00b7 Lead bell \u00b7 bars 1\u20138');
    expect(selectionLabel(doc, { kind: 'time_range', startBeat: 16, endBeat: 28, startSec: 8, endSec: 14, laneIds: ['lane2'] })).toBe('Bars 5\u20137 \u00b7 Drums');
    expect(itemName(doc, 'slc1')).toBe('Drum loop 120 \u00b7 kick');
    expect(reactionLabel('too-busy')).toBe('Too busy');
  });
  it('lane hues are stable slots', () => {
    expect(laneHueIndex(doc, 'lane2')).toBe(1);
    expect(laneHueVars(9).fill).toBe('var(--aus-hue-1-fill)');
  });
  it('formats loop chips, sample formats, pan, pitch, fit match, and instrument params', () => {
    expect(formatLoopChip(doc, 4, 16)).toBe('Loop \u00b7 bars 2\u20134');
    expect(formatSampleFormat(48000, 1)).toBe('48\u00a0kHz \u00b7 Mono');
    expect(formatPan(0)).toBe('Center');
    expect(formatPan(-0.2)).toBe('20%\u00a0L');
    expect(formatPan(0.5)).toBe('50%\u00a0R');
    expect(formatMidiNote(60)).toBe('C4');
    expect(formatFitMatch(0.003)).toBe('99.7% match');
    expect(formatFitMatchParts(0.002)).toEqual({ label: 'Fit', value: '99.8% match' });
    expect(formatLufs(-14)).toBe('\u221214.0\u00a0LUFS');
    expect(formatDbfs(-1)).toBe('\u22121.0\u00a0dBFS');
    expect(formatLoudness(-14, -1)).toBe('\u221214.0\u00a0LUFS \u00b7 \u22121.0\u00a0dBFS');
    expect(formatEngineTitle('additive')).toBe('Additive');
    expect(formatEngineTitle('fm')).toBe('FM');
    expect(formatParamLabel('amp.gain')).toBe('Gain');
    expect(formatParamLabel('amp.env')).toBe('Envelope');
    expect(formatParamLabel('pitch.tune')).toBe('Tune');
    expect(formatParamValue('amp.gain', -6)).toBe('\u22126\u00a0dB');
    expect(formatParamValue('filter.cutoff', 420)).toBe('420\u00a0Hz');
  });

  it('derives deterministic change sentences, actor names, and change entry link labels without raw ids', () => {
    const before = {
      ...doc,
      lanes: [
        { id: 'lane1', name: 'Lead bell', kind: 'instrument', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'lead' },
        { id: 'lane2', name: 'Drums', kind: 'audio', gainDb: -3, pan: 0, mute: false, solo: false, stem: 'drums' },
      ],
    } as unknown as ProjectDoc;
    const afterDrop = {
      ...before,
      lanes: [
        before.lanes[0],
        { ...before.lanes[1], gainDb: -6 },
      ],
    } as unknown as ProjectDoc;

    const dropSentence = formatChangeSentence(
      before,
      afterDrop,
      [{ op: 'lane.set', id: 'lane2', gainDb: -6 }],
      { added: [], updated: ['lane2'], removed: [] },
    );
    expect(dropSentence).toBe('Dropped Drums by 3 dB');
    expect(dropSentence).not.toContain('lane2');

    const noteOps = Array.from({ length: 8 }, (_, i) => ({
      op: 'note.add',
      patternId: 'pat1',
      pitch: 60 + i,
      startBeat: i * 0.5,
      durBeats: 0.5,
      velocity: 0.8,
    }));
    const notesSentence = formatChangeSentence(
      before,
      before,
      noteOps,
      { added: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'], updated: [], removed: [] },
    );
    expect(notesSentence).toBe('Added 8 notes to Bell motif');
    expect(notesSentence).not.toContain('pat1');

    const oldNoteDoc = { ...before, patterns: [{ ...before.patterns[0], notes: [{ id: 'n1', pitch: 64, startBeat: 0, durBeats: 1, velocity: 0.8 }] }] } as ProjectDoc;
    const newNoteDoc = { ...oldNoteDoc, patterns: [{ ...oldNoteDoc.patterns[0], notes: [{ ...oldNoteDoc.patterns[0].notes[0], startBeat: 8 }] }] };
    expect(formatChangeSentence(oldNoteDoc, newNoteDoc, [{ op: 'note.set', id: 'n1', startBeat: 8 }], { added: [], updated: ['n1'], removed: [] })).toBe('Moved E4 in Bell motif to bar 3');
    expect(formatDiffSentence(before, { added: [], updated: ['clip1'], removed: [] })).toBe('Updated Bell motif');
    expect(formatActorName({ kind: 'agent' })).toBe('Composer');
    expect(formatActorName({ kind: 'owner' })).toBe('You');
    expect(formatActorName({ kind: 'system', label: 'analysis' })).toBe('Composer');
    expect(formatActorName({ kind: 'agent', label: 'Mixer' })).toBe('Mixer');

    expect(formatChangeEntryLabel('e29_b0b8fa')).toBe('rev 29');
    expect(
      formatChangeEntryLabel(
        'e29_b0b8fa',
        () => ({ revision: 29, summary: 'Dropped Drums by 3 dB in the chorus' }),
        { preferSummary: true },
      ),
    ).toBe('Dropped Drums by 3 dB in the chorus');
    expect(formatChangeEntryLabel('e29_b0b8fa')).not.toContain('e29_b0b8fa');
  });
});

describe('formatUpdatedAgo', () => {
  const now = new Date(2026, 11, 7, 12, 0, 0).getTime();
  it('reads like a person would say it', () => {
    expect(formatUpdatedAgo(now - 20_000, now)).toBe('just now');
    expect(formatUpdatedAgo(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatUpdatedAgo(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatUpdatedAgo(now - 30 * 3_600_000, now)).toBe('yesterday');
    expect(formatUpdatedAgo(now - 4 * 86_400_000, now)).toBe('4d ago');
    expect(formatUpdatedAgo(new Date(2026, 2, 4).getTime(), now)).toBe('Mar 4');
    expect(formatUpdatedAgo(new Date(2025, 2, 4).getTime(), now)).toBe('Mar 4, 2025');
    expect(formatUpdatedAgo(now + 60_000, now)).toBe('just now');
  });
});
