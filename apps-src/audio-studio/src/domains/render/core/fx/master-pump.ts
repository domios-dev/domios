import type { MasterTelemetrySeries } from './master-telemetry';
export interface MasterPumpParams { source: string; depth: number; attackMs: number; releaseMs: number }
type Stereo = { left: Float64Array; right: Float64Array };

/** Stereo linked master ducking. Key input is pre-fader; exempt is the audible source lane. */
export function applyMasterPump(
  left: Float64Array, right: Float64Array, key: Stereo | undefined, exempt: Stereo | undefined,
  params: MasterPumpParams, sampleRate: number, bpm: number, fromBeat: number,
  depthAtBeat?: (beat: number) => number,
  telemetry?: MasterTelemetrySeries,
): void {
  if (!(sampleRate > 0) || (!depthAtBeat && params.depth <= 0)) return;
  if (params.source !== '1/4' && !key) return;
  let keyPeak = 0;
  if (key) for (let i = 0; i < left.length; i++) keyPeak = Math.max(keyPeak, Math.abs(key.left[i] ?? 0), Math.abs(key.right[i] ?? 0));
  const attack = params.attackMs <= 0 ? 0 : Math.exp(-1 / (params.attackMs * .001 * sampleRate));
  const release = Math.exp(-1 / (Math.max(.001, params.releaseMs) * .001 * sampleRate));
  const beatsPerFrame = bpm / (60 * sampleRate);
  let env = 0, depth = params.depth, telemetryIndex = 0;
  for (let i = 0; i < left.length; i++) {
    const beat = fromBeat + i * beatsPerFrame;
    if (depthAtBeat && (i & 31) === 0) depth = depthAtBeat(beat);
    const input = params.source === '1/4'
      ? Math.exp(-Math.max(0, ((beat - Math.floor(beat)) * 60 / bpm) - params.attackMs * .001) / (params.releaseMs * .001)) * (params.attackMs <= 0 ? 1 : Math.min(1, ((beat - Math.floor(beat)) * 60 / bpm) / (params.attackMs * .001)))
      : keyPeak > 0 ? Math.max(Math.abs(key!.left[i] ?? 0), Math.abs(key!.right[i] ?? 0)) / keyPeak : 0;
    const coeff = input > env ? attack : release;
    env = params.source === '1/4' ? input : coeff * env + (1 - coeff) * input;
    const gain = 1 - Math.max(0, Math.min(1, depth)) * env;
    const dryL = exempt?.left[i] ?? 0, dryR = exempt?.right[i] ?? 0;
    const beforeL = left[i], beforeR = right[i];
    if (gain !== 1) {
      left[i] = (beforeL - dryL) * gain + dryL;
      right[i] = (beforeR - dryR) * gain + dryR;
    }
    if (telemetry) {
      while (telemetryIndex < telemetry.blocks.length && i >= telemetry.blocks[telemetryIndex].end) telemetryIndex++;
      const hit = params.source === '1/4' ? beat-Math.floor(beat)<.2
        : !!key && keyPeak>0 && Math.max(Math.abs(key.left[i]),Math.abs(key.right[i]))>=keyPeak*.2;
      if (hit && telemetryIndex < telemetry.blocks.length) {
        const dl=beforeL-dryL, dr=beforeR-dryR, leftDominates=Math.abs(dl)>Math.abs(dr);
        const before=leftDominates?dl:dr, after=leftDominates?left[i]-dryL:right[i]-dryR;
        if (Math.abs(before)>=1e-8) {
          const block=telemetry.blocks[telemetryIndex];
          block.pumpSum += Math.max(0,Math.min(1,1-after/before)); block.pumpCount++;
        }
      }
    }
  }
}
