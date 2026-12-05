import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { withProjectFileLock } from '../../../../server/lock';
import { writeFileAtomic } from '../../render/core/contract-writer';

export interface RenderMeasurementIdentity { projectDir:string; renderDir:string; renderSha:string; key:unknown }
// A measurement is immutable for a render digest, target and sample window.
const pending = new Map<string, Promise<unknown>>();
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const measurementFile = (options:RenderMeasurementIdentity) => path.join(options.renderDir,'analysis',digest(options.renderSha),`${digest(options.key)}.json`);
export async function readRenderMeasurement<T>(options:RenderMeasurementIdentity):Promise<T|undefined> {
  try {
    const entry=JSON.parse(await fs.readFile(measurementFile(options),'utf8')) as {schema?:string;renderSha?:string;keyHash?:string;value?:T};
    return entry.schema==='aus.render-measurement/1' && entry.renderSha===options.renderSha &&
      entry.keyHash===digest(options.key) ? entry.value : undefined;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined; throw error; }
}
export async function writeRenderMeasurement<T>(options:RenderMeasurementIdentity, result:T):Promise<void> {
  await withProjectFileLock(options.projectDir, async () => {
    try { await fs.access(path.join(options.renderDir,'render.json')); }
    catch(error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    await writeFileAtomic(measurementFile(options),new TextEncoder().encode(JSON.stringify({schema:'aus.render-measurement/1',renderSha:options.renderSha,keyHash:digest(options.key),value:result})));
  });
}
export async function renderMeasurement<T>(options:RenderMeasurementIdentity & {
  compute:()=>Promise<T>; shouldCache?:(result:T)=>boolean;
}):Promise<T> {
  const file=measurementFile(options);
  const cached=await readRenderMeasurement<T>(options); if (cached !== undefined) return cached;
  const existing=pending.get(file); if (existing) return existing as Promise<T>;
  const work=(async () => {
    const result=await options.compute();
    if (!options.shouldCache || options.shouldCache(result)) await writeRenderMeasurement(options,result);
    return result;
  })();
  pending.set(file,work);
  try { return await work; } finally { pending.delete(file); }
}
