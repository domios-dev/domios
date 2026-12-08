import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { EntityUndoStep } from './ops-engine';
import type { Actor, OpsResult } from '../src/shared/contract';
import type { Patch } from 'immer';
import { withProjectFileLock } from './lock';
import { readProjectHead, projectExists } from './project-locator.mjs';
import { recoverProjectTransaction } from './project-transaction';
import { isMusicRevision } from '../src/shared/music-revision';
import { migrateQuestions, recoverQuestionsMigration } from './questions-migration';

const RECORD_BYTES = 24;
export interface HistoryRecord { entryId:string; revision:number; actor:Actor; kinds?:string[]; summary:string; at:string; diff:OpsResult['diff']; touchedIds:string[]; undoes?:string }
export interface UndoPayload { entryId:string; revision:number; patches:Patch[]; undoSteps:EntityUndoStep[] }
interface Offset { start:number; length:number; revision:number }

async function readExactly(file:Awaited<ReturnType<typeof open>>, buf:Buffer, position:number):Promise<void> {
  let done=0; while(done<buf.length) { const result=await file.read(buf,done,buf.length-done,position+done); if (!result.bytesRead) throw new Error('Unexpected end of indexed changelog'); done+=result.bytesRead; }
}
async function offsets(file:string, indexLen:number, dataLen:number, limit:number):Promise<Offset[]> {
  const count=Math.min(indexLen / RECORD_BYTES,Math.max(0,limit)); if (!count) return [];
  const handle=await open(file,'r');
  try {
    const buf=Buffer.alloc(count*RECORD_BYTES); await readExactly(handle,buf,indexLen-buf.length);
    return Array.from({length:count},(_,i)=>{
      const at=i*RECORD_BYTES, start=Number(buf.readBigUInt64LE(at)), length=Number(buf.readBigUInt64LE(at+8)), revision=Number(buf.readBigUInt64LE(at+16));
      if (![start,length,revision].every(Number.isSafeInteger) || length<1 || start+length>dataLen) throw new Error('Invalid committed changelog index entry');
      return {start,length,revision};
    });
  } finally { await handle.close(); }
}
async function readRecords<T>(dir:string, kind:'history'|'undo', limit:number, revision?:number):Promise<T[]> {
  for(let attempt=0;;attempt++) {
    const head=await readProjectHead(dir);
    const stem=kind==='history' ? (head.history ?? 'changelog') : head.undo;
    try {
      let items=await offsets(path.join(dir,`${stem}.idx`),kind==='history'?head.historyIndexLen:head.undoIndexLen,kind==='history'?head.historyLen:head.undoLen,limit);
      if(revision !== undefined) items=items.filter(item=>item.revision===revision);
      if(!items.length) return [];
      const file=await open(path.join(dir,`${stem}.jsonl`),'r');
      try {
        const result:T[]=[];
        for(const item of items) { const buf=Buffer.alloc(item.length); await readExactly(file,buf,item.start); const record=JSON.parse(buf.toString('utf8')); if (record.revision!==item.revision) throw new Error('Changelog record revision mismatch'); result.push(record as T); }
        return result;
      } finally { await file.close(); }
    } catch(error) { if ((error as NodeJS.ErrnoException).code==='ENOENT' && attempt===0) continue; throw error; }
  }
}
export async function readHistory(dir:string,limit:number):Promise<HistoryRecord[]> { return readRecords(dir,'history',limit); }
export async function readUndo(dir:string,revision:number,retention:number):Promise<UndoPayload|null> { return (await readRecords<UndoPayload>(dir,'undo',retention,revision))[0] ?? null; }
export async function musicChangedBetween(dir:string, from:number, to:number):Promise<boolean> {
  if (from >= to) return false;
  try {
    const head = await readProjectHead(dir);
    const entries = await readHistory(dir, head.historyIndexLen / RECORD_BYTES);
    return entries.some(entry => entry.revision > from && entry.revision <= to && isMusicRevision(entry));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}
export async function historyEnd(dir:string):Promise<number> { return (await readProjectHead(dir)).historyLen; }

/** Recover under the project lock before serving any project. */
export async function validateWorkspaceHistory(projectsRoot:string):Promise<void> {
  let projects; try { projects=await readdir(projectsRoot,{withFileTypes:true}); }
  catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT') return; throw error; }
  for(const project of projects) if(project.isDirectory()) {
    const dir=path.join(projectsRoot,project.name);
    if(await projectExists(dir)) await withProjectFileLock(dir,async()=>{ await recoverQuestionsMigration(dir); await recoverProjectTransaction(dir); await migrateQuestions(dir); },{slug:project.name});
    else {
      try { await stat(path.join(dir,'project.json')); throw new Error(`Legacy project in ${dir}; run the project-generation migration before startup.`); }
      catch(error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
    }
  }
}
