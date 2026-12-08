import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Pcm } from '../../shared/contract';
import { decodeWav, encodeWav } from './core/wav';
import { runMediaWorker } from './media-jobs';

it.each(['16','24'] as const)('decodes a %s-bit render window with the same samples as a full decode', async bits => {
  const dir=await mkdtemp(join(tmpdir(),'aus-window-'));
  try {
    const data=Float32Array.from({length:16000},(_,i)=>Math.sin(i/23)*.4);
    const bytes=encodeWav({sampleRate:8000,channels:[data,data]},bits);
    const file=join(dir,'mix.wav'); await writeFile(file,bytes);
    const actual=await runMediaWorker<Pcm>({kind:'render-window',file,startFrame:371,endFrame:2401});
    const full=decodeWav(bytes).pcm;
    expect(actual.sampleRate).toBe(8000);
    expect(actual.channels[0].length).toBe(2030);
    expect(actual.channels[0]).toEqual(full.channels[0].slice(371,2401));
    expect(actual.channels[1]).toEqual(full.channels[1].slice(371,2401));
    const empty=await runMediaWorker<Pcm>({kind:'render-window',file,startFrame:20000,endFrame:24000});
    expect(empty.channels[0].length).toBe(0);
    await expect(runMediaWorker<Pcm>({kind:'render-window',file,startFrame:0,endFrame:1,sampleRate:44100})).rejects.toThrow('Invalid render WAV metadata');
  } finally {await rm(dir,{recursive:true,force:true});}
});
