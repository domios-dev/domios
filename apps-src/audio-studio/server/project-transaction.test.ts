import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import type { ProjectDoc } from '../src/shared/contract';
import type { ChangelogEntry } from './ops-engine';
import { commitProjectTransaction, initializeProjectTransaction, recoverProjectTransaction, readCommittedProject } from './project-transaction';
import { readHistory, readUndo } from './changelog';

const initial = { schema:'aus.project/1', slug:'demo', title:'Before', revision:0 } as ProjectDoc;
const entry: ChangelogEntry = { entryId:'e1', revision:1, actor:{kind:'agent'}, summary:'change', at:'', ops:[], diff:{added:[],updated:[],removed:[]}, touchedIds:[], patches:[], inversePatches:[], undoSteps:[] };

it.each(['journal', 'document', 'undo-data', 'undo-index', 'history-data', 'history-index', 'head', 'cleanup'])('recovers after interruption at %s', async (step) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aus-transaction-'));
  try {
    await initializeProjectTransaction(dir, initial);
    await expect(commitProjectTransaction(dir, {...initial, revision:1, title:'After'}, entry, 2, (point) => {
      if (point === step) throw new Error('injected interruption');
    })).rejects.toThrow('injected interruption');
    await recoverProjectTransaction(dir);
    await recoverProjectTransaction(dir);
    expect(await readCommittedProject(dir)).toMatchObject({revision:1, title:'After'});
    expect(await readHistory(dir, 10)).toMatchObject([{entryId:'e1', revision:1}]);
    expect(await readUndo(dir, 1, 2)).toMatchObject({entryId:'e1', revision:1});
  } finally { await rm(dir, {recursive:true, force:true}); }
});

it.each(['journal', 'document', 'undo-data', 'undo-index', 'history-data', 'history-index', 'head', 'cleanup'])('replays a process exit during compaction at %s', async (step) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aus-process-crash-'));
  try {
    await initializeProjectTransaction(dir, initial);
    for (let revision=1; revision<=4; revision++) {
      await commitProjectTransaction(dir, {...initial, revision}, {...entry, revision, entryId:`e${revision}`}, 2);
    }
    const moduleUrl=pathToFileURL(path.resolve('server/project-transaction.ts')).href;
    const source=`const {commitProjectTransaction}=await import(${JSON.stringify(moduleUrl)}); const [dir,step]=process.argv.slice(1); const doc=${JSON.stringify({...initial,revision:5,title:'After crash'})}; const entry=${JSON.stringify({...entry,revision:5,entryId:'e5'})}; await commitProjectTransaction(dir,doc,entry,2,point=>{if(point===step) process.exit(73)});`;
    const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',source,dir,step],{cwd:process.cwd(),encoding:'utf8'});
    expect(child.status, child.stderr).toBe(73);
    await recoverProjectTransaction(dir);
    expect(await readCommittedProject(dir)).toMatchObject({revision:5,title:'After crash'});
    expect((await readHistory(dir,10)).map(item=>item.revision)).toEqual([1,2,3,4,5]);
    expect(await readUndo(dir,5,10)).toMatchObject({entryId:'e5'});
  } finally { await rm(dir,{recursive:true,force:true}); }
});


it('discards torn append tails before replaying the committed transaction', async () => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'aus-torn-transaction-'));
  try {
    await initializeProjectTransaction(dir,initial);
    await expect(commitProjectTransaction(dir,{...initial,revision:1},entry,2,point=>{if(point==='journal') throw new Error('interrupted');})).rejects.toThrow('interrupted');
    for (const name of ['changelog.jsonl','changelog.idx','undo.0.jsonl','undo.0.idx']) await appendFile(path.join(dir,name),'partial');
    await recoverProjectTransaction(dir);
    expect(await readCommittedProject(dir)).toMatchObject({revision:1});
    expect(await readHistory(dir,10)).toMatchObject([{entryId:'e1'}]);
    expect(await readUndo(dir,1,2)).toMatchObject({entryId:'e1'});
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it('keeps uncommitted document and history invisible to concurrent readers', async () => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'aus-head-visibility-'));
  try {
    await initializeProjectTransaction(dir,initial);
    let entered!:()=>void, release!:()=>void;
    const ready=new Promise<void>(resolve=>{entered=resolve;}), gate=new Promise<void>(resolve=>{release=resolve;});
    const pending=commitProjectTransaction(dir,{...initial,revision:1,title:'After'},entry,2,async point=>{
      if(point==='history-index') { entered(); await gate; }
    });
    await ready;
    try {
      expect(await readCommittedProject(dir)).toMatchObject({revision:0,title:'Before'});
      expect(await readHistory(dir,10)).toEqual([]);
      expect(await readUndo(dir,1,10)).toBeNull();
    } finally { release(); }
    await pending;
    expect(await readCommittedProject(dir)).toMatchObject({revision:1,title:'After'});
    expect(await readHistory(dir,10)).toMatchObject([{entryId:'e1'}]);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
