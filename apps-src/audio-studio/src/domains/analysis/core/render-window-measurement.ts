import type { Pcm, RenderManifest, ServerContext } from '../../../shared/contract';
import type { LoudnessResult } from '../../render/core/loudness';
import type { SpectralFeatures } from './types';
import type { ListenWindowMeasurement } from '../../review/core/listen';
import { runMediaWorker } from '../../library/media-jobs';
import { measurementKey } from './render-metrics';
import { readRenderMeasurement, renderMeasurement, writeRenderMeasurement } from './render-measurement';

/** Resolve one immutable rendered window, sharing loudness and spectral features across commands. */
export async function measureRenderWindow(options:{
  ctx:ServerContext; project:string; renderDir:string; manifest:RenderManifest; target:string;
  file?:string; silent?:boolean; rangeSec?:{startSec:number;endSec:number};
}):Promise<{loudness:LoudnessResult;measurement:ListenWindowMeasurement}> {
  const {ctx,project,renderDir,manifest,target,rangeSec}=options;
  const frames=Math.max(0,Math.round(manifest.durationSec*manifest.sampleRate));
  const start=rangeSec ? Math.max(0,Math.min(frames,Math.round(rangeSec.startSec*manifest.sampleRate))) : 0;
  const end=rangeSec ? Math.max(start,Math.min(frames,Math.round(rangeSec.endSec*manifest.sampleRate))) : frames;
  const identity=(kind:'loudness'|'features'|'analysis') => ({
    projectDir:ctx.store.dir(project),renderDir,renderSha:manifest.sha256,
    key:measurementKey(kind,target,start,end,manifest.sampleRate),
  });
  let pcmPromise:Promise<Pcm> | undefined;
  const load=()=>pcmPromise ??= options.silent
    ? runMediaWorker<Pcm>({kind:'silence',sampleRate:manifest.sampleRate,frames:end-start,channels:2})
    : runMediaWorker<Pcm>({kind:'render-window',file:options.file,startFrame:start,endFrame:end,sampleRate:manifest.sampleRate});
  const measurement=await renderMeasurement({ ...identity('analysis'), compute:async()=>{
    const [loudness,features]=await Promise.all([
      readRenderMeasurement<LoudnessResult>(identity('loudness')),
      readRenderMeasurement<SpectralFeatures>(identity('features')),
    ]);
    const pcm=await load();
    const computed=await runMediaWorker<{measurement:ListenWindowMeasurement;loudness:LoudnessResult;features:SpectralFeatures}>({
      kind:'render-listen-window',pcm,loudness,features,
    });
    if (!loudness) await writeRenderMeasurement(identity('loudness'),computed.loudness);
    if (!features) await writeRenderMeasurement(identity('features'),computed.features);
    return computed.measurement;
  }});
  const loudness=await renderMeasurement({...identity('loudness'),compute:async()=>
    runMediaWorker<LoudnessResult>({kind:'render-loudness',pcm:await load()})});
  return {loudness,measurement};
}
