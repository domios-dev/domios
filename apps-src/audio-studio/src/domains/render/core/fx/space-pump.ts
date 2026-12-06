export interface ReverbParams { decay: number; predelayMs: number; damp: number; size: number; type?: 'room'|'plate'|'hall' }
export interface DelayParams { division: string; feedback: number; toneHz: number; pingpong: boolean }
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** Freeverb-style stereo parallel combs followed by two series allpasses per side. */
export function applyReverb(inputL: Float64Array, inputR: Float64Array, sampleRate: number, p: ReverbParams): {left:Float64Array;right:Float64Array} {
  const n=Math.min(inputL.length,inputR.length), outL=new Float64Array(n),outR=new Float64Array(n);
  const typeScale = p.type === 'room' ? 0.82 : p.type === 'hall' ? 1.25 : 1;
  const size=clamp(p.size*typeScale,.25,2), base=[1116,1277].map((v)=>Math.max(1,Math.round(v*size*sampleRate/44100)));
  const leftLines=base.map((v)=>new Float64Array(v)), rightLines=base.map((v,i)=>new Float64Array(v+Math.round((31+i*19)*size*sampleRate/44100)));
  const leftIndex=[0,0],rightIndex=[0,0],leftDamp=[0,0],rightDamp=[0,0];
  const leftFeedback=leftLines.map((line)=>Math.pow(.001,line.length/(Math.max(.1,p.decay)*sampleRate)));
  const rightFeedback=rightLines.map((line)=>Math.pow(.001,line.length/(Math.max(.1,p.decay)*sampleRate)));
  const predelay=Math.max(0,Math.round(p.predelayMs*sampleRate/1000)), damping=clamp(p.damp,0,1);
  const allpass=(signal:Float64Array, lengths:number[])=>{
    let data=signal;
    for(const length of lengths){const buffer=new Float64Array(length),g=.5;let index=0;const next=new Float64Array(n);
      for(let i=0;i<n;i++){const x=data[i],delayed=buffer[index],y=delayed-g*x;buffer[index]=x+g*y;next[i]=y;if(++index===length)index=0;}data=next;
    }return data;
  };
  for(let i=0;i<n;i++){
    const xl=i>=predelay?inputL[i-predelay]:0,xr=i>=predelay?inputR[i-predelay]:0;let sumL=0,sumR=0;
    for(let k=0;k<2;k++){
      let j=leftIndex[k],y=leftLines[k][j];leftDamp[k]+=(y-leftDamp[k])*(1-damping);leftLines[k][j]=xl*.25+leftDamp[k]*leftFeedback[k];if(++j===leftLines[k].length)j=0;leftIndex[k]=j;sumL+=y;
      j=rightIndex[k];y=rightLines[k][j];rightDamp[k]+=(y-rightDamp[k])*(1-damping);rightLines[k][j]=xr*.25+rightDamp[k]*rightFeedback[k];if(++j===rightLines[k].length)j=0;rightIndex[k]=j;sumR+=y;
    }
    outL[i]=sumL*.5;outR[i]=sumR*.5;
  }
  const ap=[Math.round(556*size*sampleRate/44100)];
  const wetL=allpass(outL,ap),wetR=allpass(outR,ap.map((v)=>v+Math.round(17*size*sampleRate/44100)));
  return {left:wetL,right:wetR};
}

function divisionBeats(division: string): number {
  const m = /^(1\/(\d+))(d|t)?$/.exec(division);
  if (!m) throw new Error(`Unsupported delay division: ${division}`);
  const denom=Number(m[2]); return 4/denom*(m[3]==='d'?1.5:m[3]==='t'?2/3:1);
}
export function applyDelay(left: Float64Array, right: Float64Array, sampleRate: number, bpm: number, p: DelayParams): {left:Float64Array;right:Float64Array} {
  const n=Math.max(left.length,right.length), outL=left.slice(), outR=right.slice();
  const delay=Math.max(1,Math.round((60/bpm)*divisionBeats(p.division)*sampleRate));
  let toneL=0,toneR=0; const tone=1-Math.exp(-2*Math.PI*clamp(p.toneHz,20,sampleRate*.49)/sampleRate); const fb=clamp(p.feedback,0,.95);
  for(let i=delay;i<n;i++) { toneL+=(outL[i-delay]-toneL)*tone; toneR+=(outR[i-delay]-toneR)*tone; outL[i]+=p.pingpong?toneR*fb:toneL; outR[i]+=p.pingpong?toneL:toneR; }
  return {left:outL,right:outR};
}
/** Carries the envelope between blocks without changing the sample math. */
export function applyDuckBlock(target: Float64Array, source: Float64Array, sampleRate: number, depth: number, releaseMs: number, env = 0): number {
  // One-pole follower with a 2 ms attack, mirroring applyMasterPump. Following the raw
  // source sample step-for-step passed kick transients straight into the gain, so ducked
  // lanes clicked on every beat whenever the target signal was at high amplitude.
  const attack=Math.exp(-1/(2*.001*sampleRate));
  const release=Math.exp(-1/Math.max(1,releaseMs*sampleRate/1000)), amount=clamp(depth,0,1);
  for(let i=0;i<target.length;i++){
    const s=Math.abs(source[i]||0);
    const coeff=s>env?attack:release;
    env=coeff*env+(1-coeff)*s;
    target[i]*=1-amount*clamp(env,0,1);
  }
  return env;
}
export function applyDuck(target: Float64Array, source: Float64Array, sampleRate: number, depth: number, releaseMs: number): Float64Array {
  applyDuckBlock(target, source, sampleRate, depth, releaseMs);
  return target;
}
export function applyWidth(left: Float64Array, right: Float64Array, width: number, sampleRate=48000): {left:Float64Array;right:Float64Array} {
  const l=left,r=right; let low=0, prevSide=0; const lpAlpha=1-Math.exp(-2*Math.PI*150/sampleRate), hpAlpha=Math.exp(-2*Math.PI*150/sampleRate), w=clamp(width,0,2);
  const hp=[0,0,0,0], hpIn=[0,0,0,0];
  for(let i=0;i<l.length;i++){
    const mid=(left[i]+right[i])*.5, side=(left[i]-right[i])*.5; low+=lpAlpha*(mid-low);
    let highSide=side-prevSide; prevSide=side;
    for(let k=0;k<4;k++){ const input=highSide; hp[k]=hpAlpha*(hp[k]+input-hpIn[k]); hpIn[k]=input; highSide=hp[k]; }
    const highMid=mid-low; l[i]=low+highMid+highSide*w; r[i]=low+highMid-highSide*w;
  } return {left:l,right:r};
}
export function applyTape(input: Float64Array, amount: number, sampleRate: number): Float64Array {
  const out=input; const a=clamp(amount,0,1); let prev=0; const alpha=1-Math.exp(-2*Math.PI*16000/sampleRate);
  const k=1+4*a,bias=.12*a,norm=1/fastTanh(k),gain=(1-.08*a),flutterGain=.001*a;
  const phaseStep=2*Math.PI*5.3/sampleRate, phaseCos=Math.cos(phaseStep), phaseSin=Math.sin(phaseStep);
  let oscSin=0,oscCos=1;
  for(let i=0;i<out.length;i++){
    const x=input[i]; prev+=alpha*(x-prev);
    const sat=(fastTanh((prev+bias)*k)-fastTanh(bias*k))*norm;
    out[i]=sat*gain*(1+flutterGain*oscSin);
    const nextSin=oscSin*phaseCos+oscCos*phaseSin; oscCos=oscCos*phaseCos-oscSin*phaseSin; oscSin=nextSin;
  }
  return out;
}
function fastTanh(x:number):number { const x2=x*x; return clamp(x*(27+x2)/(27+9*x2),-1,1); }
export function seededNoise(length: number, seed: number): Float64Array {
  const out=new Float64Array(length); let s=seed>>>0||1; const scale=Math.pow(10,-62/20)*Math.sqrt(3); for(let i=0;i<length;i++){s^=s<<13;s^=s>>>17;s^=s<<5;out[i]=((s>>>0)/2147483648-1)*scale;} return out;
}
