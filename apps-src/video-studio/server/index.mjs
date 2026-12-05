import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { terminateAllChildProcesses } from './media.mjs';
import { closeAllBrowsers } from './capture.mjs';
import { createStudioApp as createApp } from './index/app.mjs';

export function createStudioApp(options = {}) {
  return createApp(options, import.meta.url);
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const FORBIDDEN_PORTS = new Set([7685]);

function assertSafeBindTarget(host, port) {
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind backend to non-loopback host '${host}'. Strictly bind to 127.0.0.1.`,
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port '${port}'`);
  }
  if (FORBIDDEN_PORTS.has(port)) {
    throw new Error(`Refusing to bind to reserved Domios host port ${port}`);
  }
}

export function hasRawPathTraversal(rawUrl) {
  const pathname = String(rawUrl || '/').split('?')[0];
  if (pathname.includes('\0')) return true;
  if (pathname.includes('\\')) return true;
  if (/%00|%5c/i.test(pathname)) return true;
  if (/(^|\/)(\.\.|%2e%2e|\.%2e|%2e\.)(\/|$)/i.test(pathname)) return true;
  try {
    const decodedOnce = decodeURIComponent(pathname);
    if (decodedOnce.includes('\0') || decodedOnce.includes('\\')) return true;
    if (/(^|\/)\.\.(\/|$)/.test(decodedOnce)) return true;
    if (/(^|\/)%2e%2e(\/|$)/i.test(decodedOnce)) return true;
  } catch {
    return true;
  }
  return false;
}

export async function startServer(options = {}) {
  const host = options.host ?? process.env.DOMIOS_APP_HOST ?? '127.0.0.1';
  const rawPort =
    options.port !== undefined
      ? options.port
      : Number(process.env.DOMIOS_APP_PORT || process.env.PORT || 0);
  assertSafeBindTarget(host, rawPort);

  const ctx = createStudioApp(options);
  const honoListener = getRequestListener(ctx.app.fetch);

  const server = http.createServer((req, res) => {
    if (hasRawPathTraversal(req.url)) {
      const payload = JSON.stringify({
        ok: false,
        error: 'Path traversal attempt rejected',
        code: 'path_traversal',
      });
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }
    return honoListener(req, res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(rawPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : rawPort;
  const origin = `http://${host === '::1' ? '[::1]' : host}:${actualPort}`;
  ctx.setLoopbackOrigin(origin);

  let closingPromise = null;
  const close = () => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      await ctx.exportManager.cancelAllActiveJobs();
      ctx.sseHub.closeAll();
      await Promise.allSettled([
        terminateAllChildProcesses(),
        closeAllBrowsers(),
      ]);
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    })();
    return closingPromise;
  };

  return {
    server,
    host,
    port: actualPort,
    origin,
    ...ctx,
    close,
  };
}

// ============================================================================
// Direct CLI Entrypoint (Managed App Backend: `node server/index.mjs`)
// ============================================================================

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  const parsed = { workspaceDir: undefined, projectsDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      parsed.workspaceDir = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      parsed.workspaceDir = arg.slice('--workspace='.length);
    } else if (arg === '--projects-dir' && argv[i + 1]) {
      parsed.projectsDir = argv[++i];
    } else if (arg.startsWith('--projects-dir=')) {
      parsed.projectsDir = arg.slice('--projects-dir='.length);
    }
  }
  return parsed;
}

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const host = process.env.DOMIOS_APP_HOST || '127.0.0.1';
  const port = Number(process.env.DOMIOS_APP_PORT || process.env.PORT);
  if (!Number.isInteger(port) || port <= 0) {
    console.error('Missing or invalid DOMIOS_APP_PORT / PORT environment variable');
    process.exit(1);
  }

  startServer({
    host,
    port,
    workspaceDir: cli.workspaceDir,
    projectsDir: cli.projectsDir,
  })
    .then((handle) => {
      console.log(`[video-studio-backend] listening on ${handle.origin}`);
      let shuttingDown = false;
      const shutdown = (signalName) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[video-studio-backend] received ${signalName}, shutting down...`);
        handle
          .close()
          .then(() => process.exit(0))
          .catch((err) => {
            console.error('[video-studio-backend] shutdown error:', err);
            process.exit(1);
          });
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('[video-studio-backend] failed to start:', err);
      process.exit(1);
    });
}
