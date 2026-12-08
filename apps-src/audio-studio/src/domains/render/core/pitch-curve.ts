import type { AutoPoint } from '../../../shared/contract';
import { sampleAutomation } from './fx/automation';
import type { RenderSchedule, ScheduledNote } from './schedule';

/** Per-voice pitch offset at a control boundary, in semitones. */
export function createPitchSampler(schedule: RenderSchedule, note: ScheduledNote, lanePoints?: readonly AutoPoint[]): ((frame: number) => number) | undefined {
  const duration = note.pitchDurationBeats;
  const notePoints: AutoPoint[] | undefined = note.pitchExpression !== undefined && duration !== undefined
    ? [{ beat: 0, value: 0 }, { beat: duration, value: 0, curve: 'expression', expression: note.pitchExpression }]
    : undefined;
  if (!lanePoints && !notePoints) return undefined;
  const scratch = new Float64Array(1);
  const timing = { bpm: schedule.bpm, beatsPerBar: schedule.beatsPerBar };
  const beatPerFrame = schedule.bpm / (60 * schedule.sampleRate);
  return (frame: number): number => {
    const beat = schedule.fromBeat + frame * beatPerFrame;
    let offset = lanePoints ? sampleAutomation(lanePoints, beat, 0, scratch, undefined, timing)[0] : 0;
    if (notePoints && duration !== undefined) {
      const localBeat = Math.min(Math.max(0, (frame - note.startFrame) * beatPerFrame), duration);
      offset += sampleAutomation(notePoints, localBeat, 0, scratch, undefined, timing)[0];
    }
    return Math.max(-96, Math.min(96, offset));
  };
}
