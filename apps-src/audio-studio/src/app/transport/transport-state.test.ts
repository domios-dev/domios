import { describe, expect, it } from 'vitest';
import {
  createInitialTransportState,
  formatBarBeat,
  formatTimecode,
  getListeningRevision,
  hasActiveMonitor,
  isLaneAudible,
  reduceTransport,
  syncProjectToTransport,
  toListeningSnapshot,
  toPlayheadDetail,
} from './transport-state';

describe('transport-state pure state machine', () => {
  it('handles seek, play, pause, toggle, and stop (returning to loop start or 0)', () => {
    let s = createInitialTransportState({ tempo: { bpm: 120, sig: [4, 4] }, bars: 8, revision: 2 });

    // Seek to bar 3 beat 1 (beat 8)
    let r = reduceTransport(s, { cmd: 'seek', beat: 8 });
    s = r.state;
    expect(s.beat).toBe(8);
    expect(s.playing).toBe(false);
    expect(r.effect).toEqual({ type: 'none' });

    // Play from beat 8
    r = reduceTransport(s, { cmd: 'play' });
    s = r.state;
    expect(s.playing).toBe(true);
    expect(s.source).toBe('project');
    expect(r.effect).toEqual({ type: 'play-project', offsetBeat: 8 });

    // Toggle pauses
    r = reduceTransport(s, { cmd: 'toggle' });
    s = r.state;
    expect(s.playing).toBe(false);
    expect(s.beat).toBe(8);
    expect(r.effect).toEqual({ type: 'stop-audio' });

    // Toggle plays again
    r = reduceTransport(s, { cmd: 'toggle' });
    s = r.state;
    expect(s.playing).toBe(true);

    // Stop without loop returns to 0
    r = reduceTransport(s, { cmd: 'stop' });
    s = r.state;
    expect(s.playing).toBe(false);
    expect(s.beat).toBe(0);

    // Enable loop bars 5..9 (beats 16..32), seek to 20, play, then stop -> returns to loop start (16)
    s = reduceTransport(s, { cmd: 'loop', range: { startBeat: 16, endBeat: 32 } }).state;
    expect(s.loop).toEqual({ startBeat: 16, endBeat: 32, on: true });
    s = reduceTransport(s, { cmd: 'seek', beat: 20 }).state;
    s = reduceTransport(s, { cmd: 'play' }).state;
    r = reduceTransport(s, { cmd: 'stop' });
    s = r.state;
    expect(s.playing).toBe(false);
    expect(s.beat).toBe(16);
  });

  it('supports loop-enabled on/off, fallbackRange, loop-in [, and loop-out ]', () => {
    let s = createInitialTransportState({ tempo: { bpm: 120, sig: [4, 4] }, bars: 8, revision: 1 });

    // Turn loop on with fallbackRange from selection
    s = reduceTransport(s, {
      cmd: 'loop-enabled',
      on: true,
      fallbackRange: { startBeat: 4, endBeat: 12 },
    }).state;
    expect(s.loop).toEqual({ startBeat: 4, endBeat: 12, on: true });

    // Turn loop off keeps range stored with on: false
    s = reduceTransport(s, { cmd: 'loop-enabled', on: false }).state;
    expect(s.loop).toEqual({ startBeat: 4, endBeat: 12, on: false });

    // Clear loop
    s = reduceTransport(s, { cmd: 'loop', range: null }).state;
    expect(s.loop).toBeNull();

    // Turn loop on without range defaults to full project (0..32)
    s = reduceTransport(s, { cmd: 'loop-enabled', on: true }).state;
    expect(s.loop).toEqual({ startBeat: 0, endBeat: 32, on: true });

    // Set loop-in at beat 8 and loop-out at beat 20
    s = reduceTransport(s, { cmd: 'seek', beat: 8 }).state;
    s = reduceTransport(s, { cmd: 'loop-in' }).state;
    expect(s.loop).toEqual({ startBeat: 8, endBeat: 32, on: true });

    s = reduceTransport(s, { cmd: 'seek', beat: 20 }).state;
    s = reduceTransport(s, { cmd: 'loop-out' }).state;
    expect(s.loop).toEqual({ startBeat: 8, endBeat: 20, on: true });
  });

  it('auditions a sample/slice without moving the project playhead', () => {
    let s = createInitialTransportState({ tempo: { bpm: 120, sig: [4, 4] }, bars: 8, revision: 3 });
    s = reduceTransport(s, { cmd: 'seek', beat: 12 }).state;

    const r = reduceTransport(s, {
      cmd: 'audition',
      sampleId: 'smp1',
      sliceId: 'slc2',
      startSec: 0.5,
      endSec: 1.0,
      loop: false,
    });
    s = r.state;
    expect(s.source).toBe('audition');
    expect(s.playing).toBe(true);
    expect(s.beat).toBe(12); // Project playhead preserved!
    expect(r.effect).toEqual({
      type: 'play-audition',
      audition: { sampleId: 'smp1', sliceId: 'slc2', startSec: 0.5, endSec: 1.0, loop: false },
    });

    const detail = toPlayheadDetail(s);
    expect(detail.source).toBe('audition');
    expect(detail.beat).toBe(12);
    expect(detail.sec).toBe(0.5);

    s = reduceTransport(s, { cmd: 'audition-stop' }).state;
    expect(s.source).toBe('project');
    expect(s.playing).toBe(false);
    expect(s.beat).toBe(12);
  });

  it('preserves playhead, loop, monitor, and A/B state across revision changes', () => {
    let s = createInitialTransportState({ tempo: { bpm: 120, sig: [4, 4] }, bars: 16, revision: 5 });
    s = reduceTransport(s, { cmd: 'seek', beat: 24 }).state;
    s = reduceTransport(s, { cmd: 'loop', range: { startBeat: 16, endBeat: 32 } }).state;
    s = reduceTransport(s, { cmd: 'monitor-solo', laneId: 'lane1' }).state;
    s = reduceTransport(s, { cmd: 'ab-set', revA: 5, revB: 4, active: 'B', enabled: true }).state;

    const synced = syncProjectToTransport(s, {
      tempo: { bpm: 120, sig: [4, 4] },
      bars: 16,
      revision: 6,
      lanes: [
        { id: 'lane1', name: 'Bass', kind: 'instrument', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'bass' },
        { id: 'lane2', name: 'Drums', kind: 'audio', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'drums' },
      ],
    });

    expect(synced.revision).toBe(6);
    expect(synced.beat).toBe(24);
    expect(synced.loop).toEqual({ startBeat: 16, endBeat: 32, on: true });
    expect(synced.monitor).toEqual({ solo: ['lane1'], mute: [] });
    expect(synced.ab).toEqual({ enabled: true, active: 'B', revA: 5, revB: 4 });
    expect(getListeningRevision(synced)).toBe(4);
  });

  it('computes monitor solo/mute audibility and listening snapshot', () => {
    let s = createInitialTransportState({ revision: 10 });
    expect(hasActiveMonitor(s.monitor)).toBe(false);
    expect(isLaneAudible('lane1', s.monitor)).toBe(true);
    expect(isLaneAudible('lane2', s.monitor)).toBe(true);

    s = reduceTransport(s, { cmd: 'monitor-mute', laneId: 'lane2' }).state;
    expect(hasActiveMonitor(s.monitor)).toBe(true);
    expect(isLaneAudible('lane1', s.monitor)).toBe(true);
    expect(isLaneAudible('lane2', s.monitor)).toBe(false);

    // Mute removes a lane even if it is also soloed
    s = reduceTransport(s, { cmd: 'monitor-solo', laneId: 'lane2' }).state;
    expect(isLaneAudible('lane1', s.monitor)).toBe(false);
    expect(isLaneAudible('lane2', s.monitor)).toBe(false);

    s = reduceTransport(s, { cmd: 'ab-set', revA: 10, revB: 9, active: 'A', enabled: true }).state;
    s = reduceTransport(s, { cmd: 'loop', range: { startBeat: 4, endBeat: 8 } }).state;
    expect(toListeningSnapshot(s)).toEqual({
      revision: 10,
      ab: 'A',
      monitor: { solo: ['lane2'], mute: ['lane2'] },
      loop: { startBeat: 4, endBeat: 8, on: true },
    });
  });

  it('steps bars/beats, jumps home/end and sections, and formats bar:beat + m:ss.mmm', () => {
    let s = createInitialTransportState({ tempo: { bpm: 120, sig: [4, 4] }, bars: 8, revision: 1 });
    const sections = [
      { startBeat: 0, endBeat: 8 },
      { startBeat: 8, endBeat: 16 },
      { startBeat: 16, endBeat: 32 },
    ];

    s = reduceTransport(s, { cmd: 'step', beats: 4 }).state;
    expect(s.beat).toBe(4);
    s = reduceTransport(s, { cmd: 'jump-section', direction: 'next', sections }).state;
    expect(s.beat).toBe(8);
    s = reduceTransport(s, { cmd: 'jump-section', direction: 'next', sections }).state;
    expect(s.beat).toBe(16);
    s = reduceTransport(s, { cmd: 'jump-section', direction: 'prev', sections }).state;
    expect(s.beat).toBe(8);
    s = reduceTransport(s, { cmd: 'end' }).state;
    expect(s.beat).toBe(32);
    s = reduceTransport(s, { cmd: 'home' }).state;
    expect(s.beat).toBe(0);

    expect(formatBarBeat(0, [4, 4])).toBe('1.1.00');
    expect(formatBarBeat(16, [4, 4])).toBe('5.1.00');
    expect(formatBarBeat(17.5, [4, 4])).toBe('5.2.50');
    expect(formatBarBeat(1.41, [4, 4])).toBe('1.2.41');
    expect(formatBarBeat(3.999, [4, 4])).toBe('2.1.00');
    expect(formatTimecode(0)).toBe('0:00.000');
    expect(formatTimecode(68.25)).toBe('1:08.250');
  });
});
