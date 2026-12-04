import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { renderMeasurement } from './render-measurement';

it('reuses persisted measurements per render SHA and window, including concurrent callers', async () => {
  const root=await mkdtemp(join(tmpdir(),'aus-measure-'));
  try {
    const projectDir=join(root,'project'), renderDir=join(root,'render');
    await mkdir(projectDir); await mkdir(renderDir); await writeFile(join(renderDir,'render.json'),'{}');
    const compute=vi.fn(async()=>({lufs:-12}));
    const opts={projectDir,renderDir,renderSha:'sha1',key:{kind:'loudness',start:0,end:100},compute};
    const both=await Promise.all([renderMeasurement(opts),renderMeasurement(opts)]);
    expect(both).toEqual([{lufs:-12},{lufs:-12}]); expect(compute).toHaveBeenCalledTimes(1);
    expect(await renderMeasurement(opts)).toEqual({lufs:-12}); expect(compute).toHaveBeenCalledTimes(1);
    await renderMeasurement({...opts,key:{kind:'loudness',start:0,end:50}});
    await renderMeasurement({...opts,renderSha:'sha2'});
    expect(compute).toHaveBeenCalledTimes(3);
    const shaDirs=await readdir(join(renderDir,'analysis'));
    expect(shaDirs.length).toBe(2);
    const firstDir=join(renderDir,'analysis',shaDirs[0]);
    const entry=(await readdir(firstDir))[0];
    await writeFile(join(firstDir,entry),JSON.stringify({schema:'aus.render-measurement/1',renderSha:'wrong',keyHash:'wrong',value:{lufs:99}}));
    // A corrupted envelope cannot be returned as a valid cached measurement.
    const all=[opts,{...opts,key:{kind:'loudness',start:0,end:50}},{...opts,renderSha:'sha2'}];
    for (const candidate of all) expect(await renderMeasurement(candidate)).toEqual({lufs:-12});
    expect(compute).toHaveBeenCalledTimes(4);
    expect((await readFile(join(renderDir,'render.json'),'utf8'))).toBe('{}');
  } finally { await rm(root,{recursive:true,force:true}); }
});
