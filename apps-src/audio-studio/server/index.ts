import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createServerApp } from './app';
import { parseWorkspaceArg } from './config';
import { legacyDataRoot } from '../src/cli/data-root.mjs';
import { registerWriter } from '../src/cli/storage-fence.mjs';

async function main() {
  const explicitWorkspace = process.argv.slice(2).some((arg) => arg === '--workspace' || arg.startsWith('--workspace=')) || Boolean(process.env.AUS_WORKSPACE?.trim());
  const explicitDir = explicitWorkspace ? parseWorkspaceArg(process.argv.slice(2), process.env, process.cwd()) : undefined;
  const instanceId = randomUUID();
  const releaseWriter = await registerWriter(explicitDir ?? legacyDataRoot(), instanceId);
  const workspaceDir = explicitDir ?? parseWorkspaceArg(process.argv.slice(2), process.env, process.cwd());
  const releaseDataWriter = !explicitDir && path.resolve(workspaceDir) !== path.resolve(legacyDataRoot())
    ? await registerWriter(workspaceDir, instanceId)
    : undefined;
  const rawPort = process.env.DOMIOS_APP_PORT || process.env.PORT;
  const requestedPort = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : 0;
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 ? requestedPort : 0;
  const host = '127.0.0.1';

  // Detect built static frontend next to dist/server/index.mjs (dev dist/) or at the bundle root.
  const currentFile = fileURLToPath(import.meta.url);
  const parentDist = path.resolve(path.dirname(currentFile), '..');
  const bundleRoot = path.resolve(path.dirname(currentFile), '..', '..');
  const staticDir = fs.existsSync(path.join(parentDist, 'index.html'))
    ? parentDist
    : fs.existsSync(path.join(bundleRoot, 'index.html'))
      ? bundleRoot
      : undefined;

  let actualBaseUrl: string | undefined;
  const { app } = await createServerApp({
    instanceId,
    workspaceDir,
    staticDir,
    getBaseUrl: () => actualBaseUrl,
  });

  const server = serve(
    {
      fetch: app.fetch,
      hostname: host,
      port,
    },
    (info: AddressInfo) => {
      actualBaseUrl = `http://${host}:${info.port}`;
      void (async () => {
        await releaseWriter.activate(actualBaseUrl!);
        await releaseDataWriter?.activate(actualBaseUrl!);
        console.log(`Audio Studio server listening on ${actualBaseUrl} (workspace: ${workspaceDir})`);
      })().catch((error: Error) => { console.error(`Failed to activate writer fence: ${error.message}`); process.exit(1); });
    },
  );

  const shutdown = () => {
    server.close(() => {
      void (async () => { await releaseDataWriter?.(); await releaseWriter(); })().then(() => process.exit(0), (error: Error) => { console.error(error); process.exit(1); });
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`Failed to start Audio Studio server: ${(err as Error).message}`);
  process.exit(1);
});
