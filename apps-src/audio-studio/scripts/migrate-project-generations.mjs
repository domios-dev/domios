#!/usr/bin/env node
// Offline, one-way cutover from indexed single-file projects to generation heads.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { projectExists, readProjectDocument } from '../server/project-locator.mjs';
const args=process.argv.slice(2);
const option=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
if(args.includes('--help')) { console.log('Usage: node scripts/migrate-project-generations.mjs --projects-root PATH --health-url URL [--apply]'); process.exit(0); }
const rootArg=option('--projects-root'), healthArg=option('--health-url');
if(!rootArg || !healthArg) throw new Error('Provide --projects-root and --health-url');
const root=path.resolve(rootArg), health=new URL(healthArg), apply=args.includes('--apply');
if(!['http:','https:'].includes(health.protocol) || !['127.0.0.1','localhost','[::1]'].includes(health.hostname) || !health.pathname.endsWith('/api/health')) throw new Error('Health URL must name the stopped local backend.');
async function stopped() {
  try { await fetch(health,{signal:AbortSignal.timeout(1500)}); }
  catch(error) { if(error?.cause?.code==='ECONNREFUSED') return; throw new Error(`Cannot verify stopped backend: ${error.message}`); }
  throw new Error('Backend health endpoint answered; stop it first.');
}
async function optional(file) { try{return await fs.readFile(file);}catch(error){if(error.code==='ENOENT') return null; throw error;} }
function verify(data,idx,name) {
  if(!data && !idx) return [];
  if(!data || !idx || idx.length%24) throw new Error(`${name}: missing or invalid indexed files`);
  let end=0, previous=0; const records=[];
  for(let i=0;i<idx.length;i+=24) {
    const start=Number(idx.readBigUInt64LE(i)),length=Number(idx.readBigUInt64LE(i+8)),revision=Number(idx.readBigUInt64LE(i+16));
    if(![start,length,revision].every(Number.isSafeInteger)||start!==end||length<1||start+length>data.length||revision<=previous) throw new Error(`${name}: invalid index`);
    const record=JSON.parse(data.subarray(start,start+length).toString('utf8'));
    if(record.revision!==revision || typeof record.entryId!=='string') throw new Error(`${name}: record mismatch`);
    records.push(record); end=start+length; previous=revision;
  }
  if(end!==data.length) throw new Error(`${name}: data has unindexed tail`);
  return records;
}
async function synced(file,data) { const f=await fs.open(file,'wx'); try{await f.writeFile(data);await f.sync();}finally{await f.close();} }
await stopped();
const dirs=(await fs.readdir(root,{withFileTypes:true})).filter(x=>x.isDirectory()&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(x.name));
let projects=0, histories=0, undos=0;
for(const item of dirs) {
  const dir=path.join(root,item.name), legacy=path.join(dir,'project.json');
  if(await projectExists(dir)) { await readProjectDocument(dir); continue; }
  const docBytes=await optional(legacy); if(!docBytes) continue;
  const lock=await fs.open(path.join(dir,'.lock'),'wx');
  try {
    await lock.writeFile(JSON.stringify({pid:process.pid,at:Date.now(),nonce:crypto.randomBytes(6).toString('hex')}));
    const doc=JSON.parse(docBytes.toString('utf8'));
    const [history,hidx,undo,uidx]=await Promise.all(['changelog.jsonl','changelog.idx','undo.jsonl','undo.idx'].map(name=>optional(path.join(dir,name))));
    const h=verify(history,hidx,'changelog'), u=verify(undo,uidx,'undo');
    if(!Number.isSafeInteger(doc.revision)||doc.revision<0||(h.at(-1)?.revision??0)!==doc.revision||(u.at(-1)?.revision??0)!==doc.revision) throw new Error(`${dir}: document and indexed history revisions do not match`);
    const historyByRevision=new Map(h.map(record=>[record.revision,record.entryId]));
    if(u.some(record=>historyByRevision.get(record.revision)!==record.entryId)) throw new Error(`${dir}: history and undo identities differ`);
    projects++; histories+=h.length; undos+=u.length;
    if(!apply) continue;
    await stopped();
    const head={revision:doc.revision,document:`project.${doc.revision}.json`,docSha:crypto.createHash('sha256').update(docBytes).digest('hex'),historyLen:history?.length??0,historyIndexLen:hidx?.length??0,undo:'undo.0',undoLen:undo?.length??0,undoIndexLen:uidx?.length??0};
    const nonce=crypto.randomBytes(6).toString('hex'), plans=[ [head.document,docBytes], ['undo.0.jsonl',undo??Buffer.alloc(0)], ['undo.0.idx',uidx??Buffer.alloc(0)] ];
    if(!history) plans.push(['changelog.jsonl',Buffer.alloc(0)],['changelog.idx',Buffer.alloc(0)]);
    for(const [name,bytes] of plans) {
      const target=path.join(dir,name), tmp=`${target}.${nonce}.tmp`;
      await synced(tmp,bytes); await fs.rename(tmp,target);
    }
    const backup=`${legacy}.generation-backup`;
    try { await fs.copyFile(legacy,backup,fs.constants.COPYFILE_EXCL); }
    catch (error) { if (error.code !== 'EEXIST' || !(await fs.readFile(backup)).equals(docBytes)) throw error; }
    await stopped();
    const temp=path.join(dir,`head.json.${nonce}.tmp`); await synced(temp,`${JSON.stringify(head)}\n`); await fs.rename(temp,path.join(dir,'head.json'));
    await readProjectDocument(dir);
    await fs.rm(legacy);
  } finally { await lock.close(); await fs.rm(path.join(dir,'.lock'),{force:true}); }
}
console.log(`${apply?'Migrated':'Would migrate'} ${projects} projects; ${histories} history records and ${undos} undo records verified.`);
