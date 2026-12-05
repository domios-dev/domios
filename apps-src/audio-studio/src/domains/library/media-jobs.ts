import { fileURLToPath } from 'node:url';
import { pool, type Pool } from 'workerpool';

let mediaPool: Pool | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

export async function runMediaWorker<T>(job: object): Promise<T> {
  if (idleTimer) clearTimeout(idleTimer);
  const source = import.meta.url.endsWith('.ts');
  const workerFile = fileURLToPath(new URL(source ? './media-worker-bootstrap.mjs' : './media-worker.mjs', import.meta.url));
  const current = mediaPool ??= pool(workerFile, { workerType: 'thread', minWorkers: 0, maxWorkers: 2, maxQueueSize: 128 });
  try { return await current.exec<(_: object) => T>('run', [job]); }
  finally {
    // Release idle worker heaps after large decodes, while retaining a real pool for bursts.
    idleTimer = setTimeout(() => {
      if (mediaPool === current && current.stats().activeTasks === 0 && current.stats().pendingTasks === 0) {
        mediaPool = undefined;
        void current.terminate().catch(() => {});
      }
    }, 1000);
    idleTimer.unref();
  }
}
