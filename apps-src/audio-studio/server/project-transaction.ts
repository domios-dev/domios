import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectDoc } from '../src/shared/contract';
import type { ChangelogEntry } from './ops-engine';
import { readProjectHead, readProjectDocument } from './project-locator.mjs';

interface Head { revision:number; document:string; history?:string; docSha:string; historyLen:number; historyIndexLen:number; undo:string; undoLen:number; undoIndexLen:number }
interface Journal { base:Head; head:Head; doc:string; history:string; historyIndex:string; undo:string; undoIndex:string; undoBase?:string; undoIndexBase?:string }
type Step = 'journal' | 'document' | 'undo-data' | 'undo-index' | 'history-data' | 'history-index' | 'head' | 'cleanup';
type Hook = (step:Step) => void | Promise<void>;
const headFile = (dir:string) => path.join(dir,'head.json');
const walFile = (dir:string) => path.join(dir,'transaction.wal');
const sha = (data:string) => crypto.createHash('sha256').update(data).digest('hex');
function index(start:number, length:number, revision:number): Buffer {
  const result = Buffer.alloc(24); result.writeBigUInt64LE(BigInt(start)); result.writeBigUInt64LE(BigInt(length),8); result.writeBigUInt64LE(BigInt(revision),16); return result;
}
async function syncDirectory(dir:string):Promise<void> {
  let handle;
  try { handle = await fs.open(dir,'r'); await handle.sync(); }
  catch (error) { if (!['EPERM','EACCES','EINVAL','EISDIR','ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  finally { await handle?.close(); }
}
async function atomicSynced(file:string, data:string | Buffer):Promise<void> {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(tmp,'wx');
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
  try { await fs.rename(tmp,file); await syncDirectory(path.dirname(file)); }
  catch(error) { await fs.rm(tmp,{force:true}); throw error; }
}
async function writeTail(file:string, start:number, suffix:Buffer):Promise<void> {
  let handle;
  try { handle = await fs.open(file,'r+'); }
  catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || start !== 0) throw error; handle = await fs.open(file,'w+'); }
  try {
    const st = await handle.stat();
    if (st.size < start) throw new Error(`Committed transaction data missing from ${file}`);
    await handle.truncate(start);
    let written=0;
    while(written<suffix.length) { const result=await handle.write(suffix,written,suffix.length-written,start+written); if (!result.bytesWritten) throw new Error('Short transaction write'); written+=result.bytesWritten; }
    await handle.sync();
  } finally { await handle.close(); }
}
async function truncateTail(file:string, size:number):Promise<void> {
  try { const stat=await fs.stat(file); if (stat.size === size) return; }
  catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await writeTail(file,size,Buffer.alloc(0));
}
export async function initializeProjectTransaction(dir:string, doc:ProjectDoc):Promise<void> {
  if (doc.revision !== 0) throw new Error('A new project must start at revision zero');
  await fs.mkdir(dir,{recursive:true});
  const data = `${JSON.stringify(doc,null,2)}\n`;
  const head:Head = {revision:0,document:'project.0.json',docSha:sha(data),historyLen:0,historyIndexLen:0,undo:'undo.0',undoLen:0,undoIndexLen:0};
  for(const name of ['changelog.jsonl','changelog.idx','undo.0.jsonl','undo.0.idx']) await writeTail(path.join(dir,name),0,Buffer.alloc(0));
  await atomicSynced(path.join(dir,head.document),data);
  await atomicSynced(headFile(dir),`${JSON.stringify(head)}\n`);
}
export async function readCommittedProject(dir:string):Promise<ProjectDoc> { return (await readProjectDocument(dir)).doc as ProjectDoc; }
async function cleanGenerations(dir:string, head:Head, previous?:Head):Promise<void> {
  const keep = new Set([head.document, `${head.undo}.jsonl`, `${head.undo}.idx`, ...(previous ? [previous.document, `${previous.undo}.jsonl`, `${previous.undo}.idx`] : [])]);
  for (const name of await fs.readdir(dir)) {
    if ((/^project\.\d+(?:\.questions-[0-9a-f]{24})?\.json$/.test(name) || /^undo\.(?:\d+|repair-[0-9a-f]{24})\.(?:jsonl|idx)$/.test(name)) && !keep.has(name)) await fs.rm(path.join(dir,name),{force:true});
  }
}
async function applyJournal(dir:string, journal:Journal, hook?:Hook):Promise<void> {
  const {base,head} = journal;
  await atomicSynced(path.join(dir,head.document),journal.doc); await hook?.('document');
  const undoData=path.join(dir,`${head.undo}.jsonl`), undoIdx=path.join(dir,`${head.undo}.idx`);
  const compact = head.undo !== base.undo;
  const baseData = compact ? Buffer.from(journal.undoBase!,'base64') : Buffer.alloc(0);
  const baseIndex = compact ? Buffer.from(journal.undoIndexBase!,'base64') : Buffer.alloc(0);
  await writeTail(undoData,compact ? 0 : base.undoLen,Buffer.concat([baseData,Buffer.from(journal.undo,'base64')])); await hook?.('undo-data');
  await writeTail(undoIdx,compact ? 0 : base.undoIndexLen,Buffer.concat([baseIndex,Buffer.from(journal.undoIndex,'base64')])); await hook?.('undo-index');
  await writeTail(path.join(dir,`${base.history ?? 'changelog'}.jsonl`),base.historyLen,Buffer.from(journal.history,'base64')); await hook?.('history-data');
  await writeTail(path.join(dir,`${base.history ?? 'changelog'}.idx`),base.historyIndexLen,Buffer.from(journal.historyIndex,'base64')); await hook?.('history-index');
  await atomicSynced(headFile(dir),`${JSON.stringify(head)}\n`); await hook?.('head');
  await fs.rm(walFile(dir),{force:true}); await syncDirectory(dir); await cleanGenerations(dir,head,base); await hook?.('cleanup');
}
async function currentHead(dir:string):Promise<Head> { return await readProjectHead(dir) as Head; }
export async function commitProjectTransaction(dir:string, doc:ProjectDoc, entry:ChangelogEntry, retention:number, hook?:Hook):Promise<void> {
  await recoverProjectTransaction(dir);
  const base = await currentHead(dir);
  if (doc.revision !== base.revision+1 || entry.revision !== doc.revision) throw new Error('Transaction revision mismatch');
  const docText=`${JSON.stringify(doc,null,2)}\n`;
  const history=Buffer.from(`${JSON.stringify({entryId:entry.entryId,revision:entry.revision,actor:entry.actor,kinds:entry.ops.map(op=>op.op),summary:entry.summary,at:entry.at,diff:entry.diff,touchedIds:entry.touchedIds,...(entry.undoes?{undoes:entry.undoes}:{})})}\n`);
  const undo=Buffer.from(`${JSON.stringify({entryId:entry.entryId,revision:entry.revision,patches:entry.patches,undoSteps:entry.undoSteps})}\n`);
  const compact = base.undoIndexLen / 24 >= retention * 2;
  let undoBase = Buffer.alloc(0), undoIndexBase = Buffer.alloc(0);
  if (compact) {
    const data=await fs.readFile(path.join(dir,`${base.undo}.jsonl`));
    const indexes=await fs.readFile(path.join(dir,`${base.undo}.idx`));
    const firstRecord=Math.max(0,base.undoIndexLen / 24 - retention);
    const first=Number(indexes.readBigUInt64LE(firstRecord*24));
    undoBase=Buffer.from(data.subarray(first,base.undoLen));
    undoIndexBase=Buffer.from(indexes.subarray(firstRecord*24,base.undoIndexLen));
    for(let i=0;i<undoIndexBase.length;i+=24) undoIndexBase.writeBigUInt64LE(undoIndexBase.readBigUInt64LE(i)-BigInt(first),i);
  }
  const undoLen=compact ? undoBase.length : base.undoLen;
  const undoIndexLen=compact ? undoIndexBase.length : base.undoIndexLen;
  const head:Head={...(base.history ? {history:base.history} : {}),revision:doc.revision,document:`project.${doc.revision}.json`,docSha:sha(docText),historyLen:base.historyLen+history.length,historyIndexLen:base.historyIndexLen+24,undo:compact?`undo.${doc.revision}`:base.undo,undoLen:undoLen+undo.length,undoIndexLen:undoIndexLen+24};
  const journal:Journal={base,head,doc:docText,history:history.toString('base64'),historyIndex:index(base.historyLen,history.length,entry.revision).toString('base64'),undo:undo.toString('base64'),undoIndex:index(undoLen,undo.length,entry.revision).toString('base64'),...(compact?{undoBase:undoBase.toString('base64'),undoIndexBase:undoIndexBase.toString('base64')}:{})};
  await atomicSynced(walFile(dir),`${JSON.stringify(journal)}\n`); await hook?.('journal');
  await applyJournal(dir,journal,hook);
}
export async function recoverProjectTransaction(dir:string):Promise<void> {
  let journal:Journal|undefined;
  try { journal=JSON.parse(await fs.readFile(walFile(dir),'utf8')) as Journal; }
  catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let head=await currentHead(dir);
  if (journal && (journal.head?.revision !== journal.base?.revision + 1 || journal.head.document !== `project.${journal.head.revision}.json` || sha(journal.doc) !== journal.head.docSha)) throw new Error(`Invalid transaction journal in ${dir}`);
  if (journal) {
    if (head.revision === journal.base.revision && JSON.stringify(head) === JSON.stringify(journal.base)) { await applyJournal(dir,journal); head=await currentHead(dir); }
    else if (head.revision === journal.head.revision && JSON.stringify(head) === JSON.stringify(journal.head)) { await fs.rm(walFile(dir),{force:true}); await syncDirectory(dir); }
    else throw new Error(`Transaction journal revision mismatch in ${dir}`);
  }
  await truncateTail(path.join(dir,`${head.history ?? 'changelog'}.jsonl`),head.historyLen);
  await truncateTail(path.join(dir,`${head.history ?? 'changelog'}.idx`),head.historyIndexLen);
  await truncateTail(path.join(dir,`${head.undo}.jsonl`),head.undoLen);
  await truncateTail(path.join(dir,`${head.undo}.idx`),head.undoIndexLen);
  await readCommittedProject(dir);
  const lastIds:string[]=[];
  for (const [file,dataFile,len,dataLen] of [[`${head.history ?? 'changelog'}.idx`,`${head.history ?? 'changelog'}.jsonl`,head.historyIndexLen,head.historyLen],[`${head.undo}.idx`,`${head.undo}.jsonl`,head.undoIndexLen,head.undoLen]] as const) {
    if (!len) { if (head.revision !== 0) throw new Error(`Missing revision history in ${dir}`); continue; }
    const handle=await fs.open(path.join(dir,file),'r');
    try {
      const buf=Buffer.alloc(24); const {bytesRead}=await handle.read(buf,0,24,len-24);
      if (bytesRead!==24 || Number(buf.readBigUInt64LE(16))!==head.revision || Number(buf.readBigUInt64LE(0)+buf.readBigUInt64LE(8))!==dataLen) throw new Error(`History revision mismatch in ${dir}`);
      const start=Number(buf.readBigUInt64LE(0)), length=Number(buf.readBigUInt64LE(8));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length < 1) throw new Error(`Invalid history index in ${dir}`);
      const data=await fs.open(path.join(dir,dataFile),'r');
      try {
        const raw=Buffer.alloc(length); let done=0;
        while(done<length) { const result=await data.read(raw,done,length-done,start+done); if (!result.bytesRead) throw new Error(`Incomplete history in ${dir}`); done+=result.bytesRead; }
        const record=JSON.parse(raw.toString('utf8'));
        if(record.revision!==head.revision || typeof record.entryId!=='string') throw new Error(`History revision mismatch in ${dir}`);
        lastIds.push(record.entryId);
      } finally { await data.close(); }
    }
    finally { await handle.close(); }
  }
  if (lastIds.length===2 && lastIds[0]!==lastIds[1]) throw new Error(`History identity mismatch in ${dir}`);
}
