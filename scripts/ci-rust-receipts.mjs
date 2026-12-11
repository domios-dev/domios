import fs from 'node:fs';
import path from 'node:path';

export function verifyReceipts(receipts) {
  if (receipts.filter((r) => r.mode === 'full').length !== 1) throw new Error('Expected exactly one full-suite receipt');
  if (receipts.filter((r) => r.mode === 'embeddings').length !== 1) throw new Error('Expected exactly one embeddings receipt');
  if (receipts.find(r => r.mode === 'full').os !== 'Linux') throw new Error('Full suite must cover Linux');
  if (receipts.some((r) => r.shard !== undefined && (r.mode !== 'platform' || !validShard(r.shard)))) throw new Error('Invalid Rust receipt shard');
  for (const os of ['macOS', 'Windows']) {
    // A platform tier is one receipt or one receipt per shard k of n; a missing or doubled shard is lost coverage.
    const rows = receipts.filter((r) => r.mode === 'platform' && r.os === os);
    const total = rows[0]?.shard?.total ?? 1;
    const indexes = rows.map((r) => r.shard?.index ?? 1).sort((a, b) => a - b).join();
    if (!rows.length || rows.some((r) => (r.shard?.total ?? 1) !== total)
      || indexes !== Array.from({ length: total }, (_, i) => i + 1).join()) throw new Error(`Expected every ${os} platform shard receipt`);
  }
  if (new Set(receipts.map((r) => r.sha)).size !== 1) throw new Error('Mixed source SHAs');
  for (const receipt of receipts) {
    if (receipt.exit !== 0) throw new Error(`Failed Rust ${receipt.mode} tests on ${receipt.runner}`);
    if (!(receipt.executed > 0)) throw new Error(`No executed ${receipt.mode} tests on ${receipt.runner}`);
  }
  return '| Suite | Runner | OS | Arch | Executed | Duration |\n| --- | --- | --- | --- | ---: | ---: |\n' +
    receipts.map((r) => `| ${r.mode}${r.shard ? ` ${r.shard.index}/${r.shard.total}` : ''} | ${r.runner} | ${r.os} | ${r.arch} | ${r.executed} | ${r.seconds.toFixed(1)} s |`).join('\n');
}

const validShard = (shard) => Number.isSafeInteger(shard?.index) && Number.isSafeInteger(shard?.total)
  && shard.index >= 1 && shard.index <= shard.total && Object.keys(shard).length === 2;


export function readReceipts(directory) {
  const selected = new Map();
  for (const name of fs.readdirSync(directory).filter(file => file.endsWith('.json'))) {
    const receipt = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
    const producer = [receipt.mode, receipt.os, receipt.arch || '', receipt.shard ? `${receipt.shard.index}of${receipt.shard.total}` : ''].join('/');
    const attempt = receipt.run_attempt || 1;
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid Rust receipt attempt: ' + name);
    const previous = selected.get(producer);
    if (!previous || attempt > (previous.run_attempt || 1)) selected.set(producer, receipt);
    else if (attempt === (previous.run_attempt || 1) && JSON.stringify(previous) !== JSON.stringify(receipt)) {
      throw new Error('Conflicting Rust receipts for ' + producer + ' attempt ' + attempt);
    }
  }
  return [...selected.values()];
}
