#!/usr/bin/env node
// Offline repair of surviving migrated undo records using the original backups.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { projectExists, readProjectHead, readProjectDocument } from '../server/project-locator.mjs';
import { convertUndoRecords, makeIndex, verifyPair } from './ask-migration-lib.mjs';

const args=process.argv.slice(2), option=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
const usage='Usage: node scripts/repair-ask-history.mjs --projects-root PATH --health-url URL (--all | --project SLUG...) [--apply]';
if(args.includes('--help')||args.includes('-h')) { console.log(usage); process.exit(0); }
const rootArg=option('--projects-root'), healthArg=option('--health-url'), all=args.includes('--all'), apply=args.includes('--apply');
const selected=args.flatMap((arg,i)=>arg==='--project' && args[i+1]?[args[i+1]]:[]);
if(!rootArg || !healthArg || (all && selected.length) || (!all && !selected.length) || selected.some(slug=>!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug))) throw new Error(usage);
const root=path.resolve(rootArg), health=new URL(healthArg);
if(!['http:','https:'].includes(health.protocol)||!['127.0.0.1','localhost','[::1]'].includes(health.hostname)||!health.pathname.endsWith('/api/health')) throw new Error('Health URL must name the stopped local backend.');
async function stopped() {
  try { await fetch(health,{signal:AbortSignal.timeout(1500)}); }
  catch(error) { if(error?.cause?.code==='ECONNREFUSED') return; throw new Error(`Cannot verify stopped backend: ${error.message}`); }
  throw new Error('Backend health endpoint answered; stop it first.');
}
async function optional(file) { try{return await fs.readFile(file);}catch(error){if(error.code==='ENOENT') return null;throw error;} }
async function synced(file,data) { const handle=await fs.open(file,'wx'); try{await handle.writeFile(data);await handle.sync();}finally{await handle.close();} }
async function syncDir(dir) {
  let handle; try{handle=await fs.open(dir,'r');await handle.sync();}
  catch(error){if(!['EPERM','EACCES','EINVAL','EISDIR','ENOTSUP'].includes(error.code)) throw error;}
  finally{await handle?.close();}
}
await stopped();
const dirs=(await fs.readdir(root,{withFileTypes:true})).filter(item=>item.isDirectory()&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.name)&&(all||selected.includes(item.name)));
if(!all && selected.some(slug=>!dirs.some(dir=>dir.name===slug))) throw new Error('A named project was not found.');
let projects=0, matched=0, changed=0;
for(const item of dirs) {
  const dir=path.join(root,item.name), lockPath=path.join(dir,'.lock');
  const lock=await fs.open(lockPath,'wx');
  try {
    await lock.writeFile(`${JSON.stringify({pid:process.pid,at:Date.now(),nonce:crypto.randomBytes(6).toString('hex')})}\n`);
    const backupDoc=await optional(path.join(dir,'project.json.ask-migration-backup'));
    const oldData=await optional(path.join(dir,'undo.jsonl.ask-migration-backup'));
    const oldIndex=await optional(path.join(dir,'undo.idx.ask-migration-backup'));
    if (!await projectExists(dir)) {
      if (backupDoc || oldData || oldIndex) throw new Error(`${dir}: migrate the project to generation heads before repairing asks`);
      continue;
    }
    const head=await readProjectHead(dir); const {doc:currentDoc}=await readProjectDocument(dir);
    if (!backupDoc && !oldData && !oldIndex) {
      const currentData=await fs.readFile(path.join(dir,`${head.undo}.jsonl`)), currentIndex=await fs.readFile(path.join(dir,`${head.undo}.idx`));
      if(currentData.length!==head.undoLen || currentIndex.length!==head.undoIndexLen) throw new Error(`${dir}: undo files differ from committed head`);
      const currentRecords=verifyPair(currentData,currentIndex,'current undo').records;
      const legacyAsk=currentDoc.asks?.some(ask=>ask.context && Object.hasOwn(ask.context,'legacySelection')) ||
        currentRecords.some(record=>JSON.stringify(record).includes('legacySelection') || record.undoSteps?.some(step=>step.collection==='asks' && /^cmt\d+$/.test(step.id)));
      if (legacyAsk) throw new Error(`${dir}: legacy asks exist but migration backups are missing`);
      continue;
    }
    if(!backupDoc || Boolean(oldData)!==Boolean(oldIndex)) throw new Error(`${dir}: incomplete ask migration backups`);
    if(await optional(path.join(dir,'transaction.wal'))) throw new Error(`${dir}: pending transaction; recover it before repair`);
    const legacyDoc=JSON.parse(backupDoc.toString('utf8'));
    if (!Number.isSafeInteger(legacyDoc.revision) || legacyDoc.revision<0) throw new Error(`${dir}: invalid backup document revision`);
    const data=await fs.readFile(path.join(dir,`${head.undo}.jsonl`)), index=await fs.readFile(path.join(dir,`${head.undo}.idx`));
    if(data.length!==head.undoLen||index.length!==head.undoIndexLen) throw new Error(`${dir}: undo files differ from committed head`);
    const {lines,records}=verifyPair(data,index,'current undo');
    if (!oldData) {
      if (records.some(record=>record.revision<=legacyDoc.revision && (record.patches?.some(patch=>patch.path?.[0]==='asks') || record.undoSteps?.some(step=>step.collection==='asks')))) throw new Error(`${dir}: affected undo records exist but their migration backup is missing`);
      continue;
    }
    const old=verifyPair(oldData,oldIndex,'backed-up undo').records;
    if((old.at(-1)?.revision??0)!==legacyDoc.revision) throw new Error(`${dir}: backup document and undo revisions differ`);
    const expected=convertUndoRecords(legacyDoc,old), byId=new Map(expected.map(entry=>[entry.entryId,entry]));
    let projectMatches=0, projectChanged=0;
    const nextRecords=records.map(record=>{
      const source=byId.get(record.entryId); if(!source) return record;
      if(source.revision!==record.revision) throw new Error(`${dir}: backup identity revision mismatch`);
      projectMatches++;
      const next={...record,patches:source.patches,undoSteps:source.undoSteps};
      if(!isDeepStrictEqual(next,record)) projectChanged++;
      return next;
    });
    projects++; matched+=projectMatches; changed+=projectChanged;
    if(!projectChanged || !apply) continue;
    const nextLines=nextRecords.map((record,i)=>isDeepStrictEqual(record,records[i])?lines[i]:JSON.stringify(record));
    const nextData=Buffer.from(nextLines.map(line=>`${line}\n`).join('')), nextIndex=makeIndex(nextLines,nextRecords);
    if(verifyPair(nextData,nextIndex,'repaired undo').records.length!==records.length) throw new Error(`${dir}: undo record count changed`);
    await stopped();
    const stem=`undo.repair-${crypto.randomBytes(12).toString('hex')}`, dataFile=path.join(dir,`${stem}.jsonl`), idxFile=path.join(dir,`${stem}.idx`);
    await synced(dataFile,nextData); await synced(idxFile,nextIndex); await syncDir(dir);
    const nextHead={...head,undo:stem,undoLen:nextData.length,undoIndexLen:nextIndex.length};
    const temp=path.join(dir,`head.json.${crypto.randomBytes(6).toString('hex')}.tmp`);
    await synced(temp,`${JSON.stringify(nextHead)}\n`); await stopped(); await fs.rename(temp,path.join(dir,'head.json')); await syncDir(dir);
    const actual=await readProjectHead(dir);
    const verified=verifyPair(await fs.readFile(dataFile),await fs.readFile(idxFile),'installed undo');
    if(actual.undo!==stem||verified.records.length!==records.length||verified.records.filter((record,i)=>!isDeepStrictEqual(record,records[i])).length!==projectChanged) throw new Error(`${dir}: installed repair verification failed`);
  } finally { await lock.close(); await fs.rm(lockPath,{force:true}); }
}
console.log(`${apply?'Repaired':'Would repair'} ${changed} records across ${projects} projects; ${matched} backup records matched.`);
