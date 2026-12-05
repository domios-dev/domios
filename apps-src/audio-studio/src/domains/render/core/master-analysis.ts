import type { Section } from '../../../shared/contract';
import { measureLoudness, type LoudnessResult } from './loudness';
import { summarizeTelemetry, type MasterTelemetrySeries } from './fx/master-telemetry';

export interface MasterSectionTelemetry { pumpDepth: number | null; limiterAvgDb: number | null; limiterMaxDb: number | null }
export interface MasterSectionAnalysis extends MasterSectionTelemetry {
  id: string; name: string; lufs: number; shortTermMaxLufs: number | null;
  plrDb: number; crestDb: number; lowCorrelation: number | null;
}

/** Ungated three-second BS.1770 K-weighted loudness, sampled every 100 ms. */
function shortTermMaximum(left: Float32Array | Float64Array, right: Float32Array | Float64Array, sr: number): number | null {
  const window=3*sr; if(left.length<window) return null;
  let b0:number,b1:number,b2:number,a1:number,a2:number,c0:number,c1:number,c2:number,d1:number,d2:number;
  if(sr===48000) {
    [b0,b1,b2,a1,a2]=[1.53512485958697,-2.69169618940638,1.19839281085285,-1.69065929318241,.73248077421585];
    [c0,c1,c2,d1,d2]=[1,-2,1,-1.99004745483398,.99007225036621];
  } else {
    const k=Math.tan(Math.PI*1681.974450955533/sr), q=.7071752369554196, vh=Math.pow(10,3.999843853973347/20), vb=Math.pow(vh,.4996667741545416), d=1+k/q+k*k;
    [b0,b1,b2,a1,a2]=[(vh+vb*k/q+k*k)/d,2*(k*k-vh)/d,(vh-vb*k/q+k*k)/d,2*(k*k-1)/d,(1-k/q+k*k)/d];
    const k2=Math.tan(Math.PI*38.13547087602444/sr), d0=1+k2/.5003270373238773+k2*k2;
    [c0,c1,c2,d1,d2]=[1/d0,-2/d0,1/d0,2*(k2*k2-1)/d0,(1-k2/.5003270373238773+k2*k2)/d0];
  }
  const filter=() => {let x1=0,x2=0,y1=0,y2=0; return (x:number) => {
    const y=b0*x+x1; x1=b1*x-a1*y+x2; x2=b2*x-a2*y;
    const z=c0*y+y1; y1=c1*y-d1*z+y2; y2=c2*y-d2*z; return z;
  };};
  const lfilter=filter(),rfilter=filter(), ring=new Float64Array(window);
  let sum=0,max=-120;
  for(let i=0;i<left.length;i++) {
    const l=lfilter(left[i]),r=rfilter(right[i]),power=l*l+r*r,slot=i%window;
    sum+=power-ring[slot]; ring[slot]=power;
    if(i+1>=window && (i+1-window)%Math.max(1,Math.round(sr/10))===0) max=Math.max(max,sum>0?-.691+10*Math.log10(sum/window):-120);
  }
  return max;
}

/** Analyze section audio; telemetry is supplied by the actual render when available. */
export function analyzeMasterSections(pcm: { sampleRate: number; channels: ReadonlyArray<Float32Array | Float64Array> }, sections: Section[], bpm: number, telemetry?: MasterSectionTelemetry[], knownLoudness?: LoudnessResult[], offsetFrames = 0): MasterSectionAnalysis[] {
  const sr=pcm.sampleRate, channels=pcm.channels;
  return sections.map((section,index) => {
    const start=Math.max(0,Math.round(section.startBeat*60/bpm*sr)-offsetFrames);
    const end=Math.min(channels[0]?.length ?? 0,Math.round(section.endBeat*60/bpm*sr)-offsetFrames);
    const left=channels[0]?.subarray(start,end) ?? new Float32Array(0);
    const right=channels[1]?.subarray(start,end) ?? left;
    const loud=knownLoudness?.[index] ?? measureLoudness([left,right],sr);
    const shortTermMaxLufs=shortTermMaximum(left,right,sr);
    let peak=0,power=0,ll=0,rr=0,lr=0;
    const w=2*Math.PI*150/sr, c=Math.cos(w), alpha=Math.sin(w)/Math.SQRT2, a0=1+alpha;
    const b0=(1-c)*.5/a0,b1=(1-c)/a0,a1=-2*c/a0,a2=(1-alpha)/a0;
    const filter=() => { let z1=0,z2=0,z3=0,z4=0; return (x:number) => {
      const y=b0*x+z1; z1=b1*x-a1*y+z2; z2=b0*x-a2*y;
      const z=b0*y+z3; z3=b1*y-a1*z+z4; z4=b0*y-a2*z; return z;
    }; };
    const lowL=filter(),lowR=filter();
    for(let i=0;i<left.length;i++) {
      const l=left[i],r=right[i]; peak=Math.max(peak,Math.abs(l),Math.abs(r)); power+=(l*l+r*r)*.5;
      const fl=lowL(l),fr=lowR(r); ll+=fl*fl; rr+=fr*fr; lr+=fl*fr;
    }
    const rms=left.length?Math.sqrt(power/left.length):0;
    return { id:section.id,name:section.name,lufs:loud.loudnessLufs,shortTermMaxLufs,
      plrDb:loud.peakDbfs-loud.loudnessLufs,crestDb:peak>0&&rms>0?20*Math.log10(peak/rms):0,
      lowCorrelation:ll>0&&rr>0?lr/Math.sqrt(ll*rr):null,
      pumpDepth:telemetry?.[index]?.pumpDepth ?? null, limiterAvgDb:telemetry?.[index]?.limiterAvgDb ?? null,
      limiterMaxDb:telemetry?.[index]?.limiterMaxDb ?? null };
  });
}

/** Boundaries are recorded at section and bar edges, so requested windows use exact aggregates. */
export function telemetryForSections(series: MasterTelemetrySeries | undefined, sections:Section[], bpm:number): MasterSectionTelemetry[] | undefined {
  if (!series) return undefined;
  return summarizeTelemetry(series,sections.map(section=>({
    start:Math.max(0,Math.round(section.startBeat*60/bpm*series.sampleRate)),
    end:Math.max(0,Math.round(section.endBeat*60/bpm*series.sampleRate)),
  })));
}
