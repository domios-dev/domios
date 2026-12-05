import { applyPatches, enablePatches, produceWithPatches } from 'immer';
import { isDeepStrictEqual } from 'node:util';

enablePatches();
export function convertComment(comment) {
  const { text, status, ...rest } = comment;
  return { ...rest, question:text, status:status === 'working' ? (comment.replies?.some(reply => reply.author?.kind === 'agent') ? 'answered' : 'open') : status,
    context:{legacySelection:comment.selection}, capturedStill:null };
}
export function convertDoc(doc) {
  if (!Array.isArray(doc.comments)) return null;
  if (doc.asks !== undefined) throw new Error(`Both asks and comments exist in ${doc.slug}`);
  const { comments, ...rest } = doc;
  return {doc:{...rest,asks:comments.map(convertComment)},count:comments.length};
}

// Update a draft structurally so derived patches affect only changed fields.
function reconcile(draft, next) {
  if (Array.isArray(draft)) {
    const common=Math.min(draft.length,next.length);
    for (let i=0;i<common;i++) update(draft,i,next[i]);
    if (draft.length>next.length) draft.length=next.length;
    else for (let i=common;i<next.length;i++) draft.push(next[i]);
    return;
  }
  for (const key of Object.keys(draft)) if (!Object.hasOwn(next,key)) delete draft[key];
  for (const key of Object.keys(next)) update(draft,key,next[key]);
}
function update(draft,key,next) {
  const previous=draft[key];
  if (previous && next && typeof previous==='object' && typeof next==='object' && Array.isArray(previous)===Array.isArray(next)) reconcile(previous,next);
  else if (!isDeepStrictEqual(previous,next)) draft[key]=next;
}

// Each undo step stores the state immediately before its entry. Reconstruct
// backwards from the backed-up document, then replay each original patch in
// order and diff its converted before/after states.
export function convertUndoRecords(doc, records) {
  if (!doc || !Array.isArray(doc.comments)) throw new Error('Legacy document is required to reconstruct comment history');
  let after = structuredClone(doc.comments);
  const result = records.slice();
  for (let i=records.length-1;i>=0;i--) {
    const entry=records[i];
    if (!Array.isArray(entry.patches) || !Array.isArray(entry.undoSteps)) throw new Error(`Invalid undo record ${entry.entryId}`);
    const steps=entry.undoSteps.filter(step=>step.collection==='comments');
    const relevant=entry.patches.some(patch=>patch.path?.[0]==='comments');
    if (!steps.length && !relevant) continue;
    if (!steps.length || !relevant) throw new Error(`Cannot reconstruct comment history at ${entry.entryId}`);
    const before=structuredClone(after);
    for (const step of steps.filter(step=>step.action==='remove')) {
      const index=before.findIndex(item=>item.id===step.id);
      if(index<0) throw new Error(`Missing added comment ${step.id} at ${entry.entryId}`);
      before.splice(index,1);
    }
    for (const step of steps.filter(step=>step.action==='restore')) {
      const index=before.findIndex(item=>item.id===step.id);
      if(index<0 || !step.before || step.before.id!==step.id) throw new Error(`Missing prior comment ${step.id} at ${entry.entryId}`);
      before[index]=structuredClone(step.before);
    }
    for (const step of steps.filter(step=>step.action==='insert').sort((a,b)=>a.index-b.index)) {
      if(!step.before || step.before.id!==step.id || !Number.isInteger(step.index) || step.index<0 || step.index>before.length || before.some(item=>item.id===step.id)) throw new Error(`Invalid removed comment ${step.id} at ${entry.entryId}`);
      before.splice(step.index,0,structuredClone(step.before));
    }
    if (steps.some(step=>!['remove','restore','insert'].includes(step.action))) throw new Error(`Invalid comment undo action at ${entry.entryId}`);
    let state={comments:before}; const patches=[];
    for (const patch of entry.patches) {
      if (patch.path?.[0]!=='comments') { patches.push(patch); continue; }
      const next=applyPatches(state,[patch]);
      if(!Array.isArray(next.comments)) throw new Error(`Invalid comment patch at ${entry.entryId}`);
      const convertedBefore={asks:state.comments.map(convertComment)};
      const convertedAfter=next.comments.map(convertComment);
      const [, derived]=produceWithPatches(convertedBefore,draft=>{reconcile(draft.asks,convertedAfter);});
      patches.push(...derived); state=next;
    }
    if (!isDeepStrictEqual(state.comments,after)) throw new Error(`Comment patch replay mismatch at ${entry.entryId}`);
    const undoSteps=entry.undoSteps.map(step=>step.collection==='comments'
      ? {...step,collection:'asks',...(step.before ? {before:convertComment(step.before)} : {})} : step);
    result[i]={...entry,patches,undoSteps};
    after=before;
  }
  return result;
}

export function indexLines(raw, name) {
  if (raw.length && raw.at(-1)!==10) throw new Error(`${name}: missing final newline`);
  const lines=raw.toString('utf8').split('\n'); lines.pop();
  const records=lines.map(line=>JSON.parse(line));
  if(records.some((record,i)=>typeof record.entryId!=='string' || !Number.isSafeInteger(record.revision) || (i>0 && record.revision<=records[i-1].revision))) throw new Error(`${name}: invalid identity or revision order`);
  if(new Set(records.map(record=>record.entryId)).size!==records.length) throw new Error(`${name}: duplicate entry identity`);
  return {lines,records};
}
export function makeIndex(lines,records) {
  let offset=0;
  return Buffer.concat(lines.map((line,i)=>{const length=Buffer.byteLength(`${line}\n`), index=Buffer.alloc(24); index.writeBigUInt64LE(BigInt(offset)); index.writeBigUInt64LE(BigInt(length),8); index.writeBigUInt64LE(BigInt(records[i].revision),16); offset+=length; return index;}));
}
export function verifyPair(data,index,name) {
  const {lines,records}=indexLines(data,name);
  if(!index.equals(makeIndex(lines,records))) throw new Error(`${name}: index count or offsets do not match`);
  return {lines,records};
}
