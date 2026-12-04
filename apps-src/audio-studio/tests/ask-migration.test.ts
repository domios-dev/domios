import { applyPatches, enablePatches } from 'immer';
enablePatches();
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { readUndo } from '../server/changelog';

function writeIndexed(dir: string, name: string, entries: any[]) {
  let offset = 0;
  const lines = entries.map((entry) => Buffer.from(`${JSON.stringify(entry)}\n`));
  const index = lines.map((line, i) => { const record = Buffer.alloc(24); record.writeBigUInt64LE(BigInt(offset)); record.writeBigUInt64LE(BigInt(line.length), 8); record.writeBigUInt64LE(BigInt(entries[i].revision), 16); offset += line.length; return record; });
  writeFileSync(join(dir, `${name}.jsonl`), Buffer.concat(lines));
  writeFileSync(join(dir, `${name}.idx`), Buffer.concat(index));
}

it('migrates selected records and indexed undo, keeps adjacent backups, and is idempotent', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  const root = mkdtempSync(join(tmpdir(), 'aus-ask-migration-'));
  try {
    const dir = join(root, 'demo'); mkdirSync(join(dir, 'revisions'), { recursive: true });
    const comment = { id: 'cmt1', author: { kind: 'owner' }, createdAt: '2026-01-01', text: 'Why?', status: 'working', selection: { kind: 'clip', clipId: 'clip1' }, revision: 1, replies: [{ author: { kind: 'agent' }, at: '2026-01-02', text: 'Because' }] };
    const doc = { slug: 'demo', title: 'Untouched', comments: [comment] };
    writeFileSync(join(dir, 'project.json'), JSON.stringify(doc));
    writeFileSync(join(dir, 'revisions', '1.json'), JSON.stringify(doc));
    writeIndexed(dir, 'changelog', [{ entryId: 'e1', revision: 1, summary: 'Added a comment', touchedIds: ['cmt1'] }, { entryId: 'e2', revision: 2, summary: 'Changed lane', touchedIds: ['lane1'] }]);
    writeIndexed(dir, 'undo', [{ entryId: 'e1', revision: 1, patches: [{ op: 'add', path: ['comments', 0], value: comment }], undoSteps: [{ collection: 'comments', action: 'remove', id: 'cmt1' }] }, { entryId: 'e2', revision: 2, patches: [], undoSteps: [] }]);
    const originalUnrelated = readFileSync(join(dir, 'changelog.jsonl'), 'utf8').split('\n')[1];
    const script = resolve('scripts/migrate-comments-to-asks.mjs');
    const args = [script, '--projects-root', root, '--health-url', `http://127.0.0.1:${port}/api/health`, '--all'];
    execFileSync(process.execPath, args);
    expect(JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).comments).toHaveLength(1);
    execFileSync(process.execPath, [...args, '--apply']);
    const migrated = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
    expect(migrated).toMatchObject({ title: 'Untouched', asks: [{ id: 'cmt1', question: 'Why?', status: 'answered', context: { legacySelection: comment.selection }, capturedStill: null, replies: comment.replies }] });
    expect(migrated.comments).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, 'revisions', '1.json'), 'utf8')).asks).toEqual(migrated.asks);
    const undo = JSON.parse(readFileSync(join(dir, 'undo.jsonl'), 'utf8').split('\n')[0]);
    expect(undo.patches[0].path).toEqual(['asks', 0]); expect(undo.undoSteps[0].collection).toBe('asks');
    expect(readFileSync(join(dir, 'changelog.jsonl'), 'utf8').trim().split('\n').map(line=>JSON.parse(line).entryId)).toEqual(['e1', 'e2']);
    expect(readFileSync(join(dir, 'changelog.jsonl'), 'utf8').split('\n')[1]).toBe(originalUnrelated);
    expect(JSON.parse(readFileSync(join(dir, 'project.json.ask-migration-backup'), 'utf8')).comments).toEqual([comment]);
    expect(execFileSync(process.execPath, [...args, '--apply'], { encoding: 'utf8' })).toContain('Migrated 0 documents containing 0 questions and 0 indexed history records');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('converts a historical working patch using the agent reply in its before state', async () => {
  const server=createServer();
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  const root=mkdtempSync(join(tmpdir(),'aus-ask-status-'));
  try {
    const dir=join(root,'demo'); mkdirSync(dir);
    const before={id:'cmt1',text:'Why?',status:'open',selection:{kind:'clip',clipId:'clip1'},replies:[{author:{kind:'agent'},text:'Because'}]};
    const after={...before,status:'working'};
    writeFileSync(join(dir,'project.json'),JSON.stringify({slug:'demo',revision:1,comments:[after]}));
    writeIndexed(dir,'changelog',[{entryId:'e1',revision:1,summary:'changed',touchedIds:['cmt1']}]);
    writeIndexed(dir,'undo',[{entryId:'e1',revision:1,patches:[{op:'replace',path:['comments',0,'status'],value:'working'}],undoSteps:[{collection:'comments',action:'restore',id:'cmt1',before}]}]);
    const args=[resolve('scripts/migrate-comments-to-asks.mjs'),'--projects-root',root,'--health-url',`http://127.0.0.1:${port}/api/health`,'--all','--apply'];
    execFileSync(process.execPath,args);
    const migrated=JSON.parse(readFileSync(join(dir,'project.json'),'utf8'));
    const patch=JSON.parse(readFileSync(join(dir,'undo.jsonl'),'utf8')).patches[0];
    const convertedBefore={asks:[{...before,question:before.text,context:{legacySelection:before.selection},capturedStill:null}]};
    delete (convertedBefore.asks[0] as Partial<typeof convertedBefore.asks[0]>).text;
    expect(applyPatches(convertedBefore,[patch]).asks[0].status).toBe(migrated.asks[0].status);
    expect(migrated.asks[0].status).toBe('answered');
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it('repairs surviving migrated records from backups without changing newer edits and is idempotent', async () => {
  const server=createServer();
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  const root=mkdtempSync(join(tmpdir(),'aus-ask-repair-'));
  try {
    const dir=join(root,'demo'); mkdirSync(dir);
    const before={id:'cmt1',text:'Why?',status:'open',selection:{kind:'clip',clipId:'clip1'},replies:[{author:{kind:'agent'},text:'Because'}]};
    const after={...before,status:'working'};
    writeFileSync(join(dir,'project.json.ask-migration-backup'),JSON.stringify({slug:'demo',revision:1,comments:[after]}));
    writeIndexed(dir,'undo',[{entryId:'e1',revision:1,patches:[{op:'replace',path:['comments',0,'status'],value:'working'}],undoSteps:[{collection:'comments',action:'restore',id:'cmt1',before}]}]);
    renameSync(join(dir,'undo.jsonl'),join(dir,'undo.jsonl.ask-migration-backup'));
    renameSync(join(dir,'undo.idx'),join(dir,'undo.idx.ask-migration-backup'));
    const convertedBefore={...before,question:before.text,context:{legacySelection:before.selection},capturedStill:null};
    delete (convertedBefore as Partial<typeof convertedBefore>).text;
    const migrated={...convertedBefore,status:'answered'};
    const newer={entryId:'e2',revision:2,patches:[{op:'replace',path:['title'],value:'Newer'}],undoSteps:[]};
    writeFileSync(join(dir,'project.json'),JSON.stringify({slug:'demo',revision:2,title:'Newer',asks:[migrated]}));
    writeIndexed(dir,'changelog',[{entryId:'e1',revision:1,summary:'changed',touchedIds:['cmt1']},{entryId:'e2',revision:2,summary:'newer',touchedIds:['project']}]);
    writeIndexed(dir,'undo',[{entryId:'e1',revision:1,patches:[{op:'replace',path:['asks',0,'status'],value:'open'}],undoSteps:[{collection:'asks',action:'restore',id:'cmt1',before:convertedBefore}]},newer]);
    const common=['--projects-root',root,'--health-url',`http://127.0.0.1:${port}/api/health`];
    execFileSync(process.execPath,[resolve('scripts/migrate-project-generations.mjs'),...common,'--apply']);
    const args=[resolve('scripts/repair-ask-history.mjs'),...common,'--all','--apply'];
    expect(execFileSync(process.execPath,args,{encoding:'utf8'})).toContain('Repaired 1 records');
    const repaired=await readUndo(dir,1,10);
    expect(applyPatches({asks:[convertedBefore]},repaired!.patches).asks[0].status).toBe('answered');
    expect(await readUndo(dir,2,10)).toEqual(newer);
    expect(execFileSync(process.execPath,args,{encoding:'utf8'})).toContain('Repaired 0 records');
    rmSync(join(dir,'project.json.ask-migration-backup'));
    rmSync(join(dir,'undo.jsonl.ask-migration-backup'));
    rmSync(join(dir,'undo.idx.ask-migration-backup'));
    expect(()=>execFileSync(process.execPath,args,{encoding:'utf8',stdio:'pipe'})).toThrow(/migration backups are missing/);
    expect(await readUndo(dir,2,10)).toEqual(newer);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it('derives the status change caused by adding an agent reply while working', async () => {
  const {convertUndoRecords,convertComment}=await import('../scripts/ask-migration-lib.mjs');
  const before={id:'cmt1',text:'Question',status:'working',selection:{kind:'clip',clipId:'clip1'},replies:[]};
  const reply={author:{kind:'agent'},text:'Answer'};
  const after={...before,replies:[reply]};
  const [record]=convertUndoRecords({comments:[after]},[{entryId:'e1',revision:1,patches:[{op:'add',path:['comments',0,'replies',0],value:reply}],undoSteps:[{collection:'comments',action:'restore',id:'cmt1',before}]}]);
  expect(applyPatches({asks:[convertComment(before)]},record.patches)).toEqual({asks:[convertComment(after)]});
  expect(record.patches.some((patch:{path:Array<string|number>})=>patch.path.at(-1)==='status')).toBe(true);
});
