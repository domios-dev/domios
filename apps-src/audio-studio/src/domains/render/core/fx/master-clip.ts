/** First-order antiderivative antialiasing at two-times oversampling. */
export function applyMasterClipStereo(left:Float64Array,right:Float64Array,params:{ceilingDb:number;knee:number},sampleRate:number):void {
  if(!(sampleRate>0)||left.length===0) return;
  const ceiling=Math.pow(10,params.ceilingDb/20), drive=1+Math.max(0,Math.min(1,params.knee))*.5;
  const scale=drive/ceiling, integralScale=ceiling/scale;
  const table=new Float64Array(16385), slope=new Float64Array(16385), step=1/2048;
  for(let i=0;i<table.length;i++){ const x=i*step; table[i]=x+Math.log1p(Math.exp(-2*x))-Math.LN2; slope[i]=Math.tanh(x); }
  const integral=(x:number) => {
    const z=Math.abs(x)*scale, f=z*2048, i=Math.floor(f);
    if(i>=16384) return integralScale*(z-Math.LN2);
    const t=f-i,t2=t*t,t3=t2*t;
    return integralScale*((2*t3-3*t2+1)*table[i]+(t3-2*t2+t)*step*slope[i]+(-2*t3+3*t2)*table[i+1]+(t3-t2)*step*slope[i+1]);
  };
  const interp=new Float64Array(16); let is=0;
  for(let k=0;k<16;k++){const x=k-7.5, win=.42-.5*Math.cos(2*Math.PI*k/15)+.08*Math.cos(4*Math.PI*k/15);interp[k]=Math.sin(Math.PI*x)/(Math.PI*x)*win;is+=interp[k];}
  for(let k=0;k<16;k++)interp[k]/=is;
  const fir=new Float64Array(33);let fs=0;
  for(let k=0;k<33;k++){const x=k-16,win=.42-.5*Math.cos(2*Math.PI*k/32)+.08*Math.cos(4*Math.PI*k/32);fir[k]=.45*(x===0?1:Math.sin(Math.PI*.45*x)/(Math.PI*.45*x))*win;fs+=fir[k];}
  for(let k=0;k<33;k++)fir[k]/=fs;
  const process=(buffer:Float64Array) => {
    const n=buffer.length,source=buffer.slice(),ring=new Float64Array(66);let generated=-1,previous=0,previousIntegral=0;
    for(let i=0;i<n;i++){
      const center=2*i,last=center+16;
      while(generated<last){
        generated++;let x=0;
        if(generated<2*n){const base=generated>>1;
          if((generated&1)===0)x=source[base];
          else if(base>=7&&base+8<n){for(let k=0;k<16;k++)x+=source[base+k-7]*interp[k];}
          else {for(let k=0;k<16;k++){const j=base+k-7;if(j>=0&&j<n)x+=source[j]*interp[k];}}
        }
        const integralX=integral(x),diff=x-previous;
        const y=Math.abs(diff)<1e-5?ceiling*Math.tanh((x+previous)*.5*scale):(integralX-previousIntegral)/diff;
        previous=x;previousIntegral=integralX;const at=generated%33;ring[at]=y;ring[at+33]=y;
      }
      let value=0;
      if(center>=16){const at=(center-16)%33;value=fir[16]*ring[at+16];for(let k=0;k<16;k++)value+=fir[k]*(ring[at+k]+ring[at+32-k]);}
      else for(let k=0;k<33;k++){const j=center+k-16;if(j>=0)value+=ring[j%33]*fir[k];}
      buffer[i]=value;
    }
  };
  process(left);process(right);
}
