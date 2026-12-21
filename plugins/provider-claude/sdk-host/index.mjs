import {
  BoundedJsonRpcTransport,
  MAX_PENDING_REQUESTS,
  RPC_ERROR,
  collectSecrets,
  makeRpcError,
  makeRpcResult,
} from "./protocol.mjs";
import { ClaudeSdkSessionManager } from "./sessionManager.mjs";

const secrets = collectSecrets(process.env);
const transport = new BoundedJsonRpcTransport(process.stdin, process.stdout, { secrets });

const manager = new ClaudeSdkSessionManager({
  env: process.env,
  nodeVersion: process.version,
  emit: (frame) => {
    transport.send(frame);
  },
});

let inFlight = 0;

transport.onMessage(async (frame) => {
  const hasId = Object.prototype.hasOwnProperty.call(frame, "id");
  const id = hasId ? frame.id : null;
  const method = typeof frame.method === "string" ? frame.method : null;
  if (!method) {
    const isClientReply = hasId && (
      Object.prototype.hasOwnProperty.call(frame, "result")
      || Object.prototype.hasOwnProperty.call(frame, "error")
    );
    if (isClientReply) {
      manager.handleClientResponse(id, frame.result, frame.error);
      return;
    }
    if (hasId) {
      transport.send(makeRpcError(id, RPC_ERROR.INVALID_REQUEST, "Missing JSON-RPC method", undefined, secrets));
    }
    return;
  }
  if (!hasId && method === "session/cancelCompact") {
    await manager.handle(method, frame.params || {}).catch(() => {});
    return;
  }
  if (inFlight >= MAX_PENDING_REQUESTS) {
    if (hasId) {
      transport.send(makeRpcError(id, RPC_ERROR.BACKPRESSURE, "Too many concurrent SDK requests", undefined, secrets));
    }
    return;
  }
  inFlight++;
  try {
    const result = await manager.handle(method, frame.params || {});
    if (hasId) {
      transport.send(makeRpcResult(id, result));
    }
  } catch (error) {
    if (hasId) {
      const code = typeof error?.rpcCode === "number" ? error.rpcCode : RPC_ERROR.INTERNAL_ERROR;
      const message = error instanceof Error ? error.message : String(error);
      transport.send(makeRpcError(id, code, message, error?.rpcData, secrets));
    }
  } finally {
    inFlight--;
  }
});

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  await manager.close();
  transport.close("shutdown");
  process.exit(code);
}

transport.onClose(() => {
  void shutdown(0);
});

process.on("SIGTERM", () => {
  void shutdown(0);
});
process.on("SIGINT", () => {
  void shutdown(0);
});

transport.start();
