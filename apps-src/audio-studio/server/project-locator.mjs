import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// The head is the only mutable pointer to committed project data.
export async function readProjectHead(dir) {
  const head = JSON.parse(await fs.readFile(path.join(dir, 'head.json'), 'utf8'));
  if (!head || !Number.isSafeInteger(head.revision) || head.revision < 0 ||
      !new RegExp(`^project\\.${head.revision}(?:\\.questions-[0-9a-f]{24})?\\.json$`).test(head.document) ||
      (head.history !== undefined && !/^changelog(?:\.questions-[0-9a-f]{24})?$/.test(head.history)) || !/^undo\.(?:\d+|repair-[0-9a-f]{24})$/.test(head.undo) ||
      !/^[0-9a-f]{64}$/.test(head.docSha) ||
      ![head.historyLen, head.historyIndexLen, head.undoLen, head.undoIndexLen].every(n => Number.isSafeInteger(n) && n >= 0) ||
      head.historyIndexLen % 24 || head.undoIndexLen % 24) throw new Error(`Invalid project head in ${dir}`);
  return head;
}

export async function readProjectDocument(dir) {
  for (let attempt = 0; ; attempt++) {
    const head = await readProjectHead(dir);
    try {
      const raw = await fs.readFile(path.join(dir, head.document));
      if (crypto.createHash('sha256').update(raw).digest('hex') !== head.docSha) throw new Error(`Project document checksum mismatch in ${dir}`);
      const doc = JSON.parse(raw);
      if (doc.revision !== head.revision) throw new Error(`Project document revision mismatch in ${dir}`);
      return { head, doc };
    } catch (error) {
      if (error?.code === 'ENOENT' && attempt === 0) continue;
      throw error;
    }
  }
}

export async function projectExists(dir) {
  try { await fs.access(path.join(dir, 'head.json')); return true; }
  catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}
