import { applyWidth } from './space-pump';

/** Runs the existing 150 Hz mono crossover once and scales its high side. */
export function applyAutomatedWidth(left: Float64Array, right: Float64Array, sampleRate: number, widthAtFrame: (frame: number) => number): void {
  applyWidth(left,right,1,sampleRate);
  let width=1;
  for(let i=0;i<left.length;i++) {
    if((i&31)===0) width=Math.max(0,Math.min(2,widthAtFrame(i)));
    const mid=(left[i]+right[i])*.5, side=(left[i]-right[i])*.5*width;
    left[i]=mid+side; right[i]=mid-side;
  }
}
