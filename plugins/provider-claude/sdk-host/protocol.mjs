export const MAX_INBOUND_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_OUTBOUND_QUEUE = 256;
export const MAX_PENDING_REQUESTS = 64;

export const RPC_ERROR = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  THREAD_NOT_FOUND: -32004,
  RUNTIME_UNAVAILABLE: -32010,
  ENTITLEMENT_BLOCKED: -32011,
  ACCOUNT_MISMATCH: -32012,
  ONBOARDING_REQUIRED: -32013,
  BACKPRESSURE: -32096,
  FRAME_TOO_LARGE: -32097,
});

const SECRET_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODETERM_API_TOKEN",
];

export function collectSecrets(env) {
  const secrets = [];
  if (!env || typeof env !== "object") return secrets;
  for (const key of SECRET_KEYS) {
    const val = env[key];
    if (typeof val === "string" && val.trim().length >= 4) {
      secrets.push(val.trim());
    }
  }
  return secrets;
}

export function redactText(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join("<redacted>");
    }
  }
  out = out.replace(/https:\/\/[^\s"'<>]*(?:\/oauth\/authorize|claude\.ai\/oauth|console\.anthropic\.com\/oauth)[^\s"'<>]*/gi, "<redacted-oauth-url>");
  out = out.replace(/([?&](?:code|access_token|refresh_token|oauth_token|token|state)=)[^&\s"'<>]+/gi, "$1<redacted>");
  out = out.replace(/(?:sk-ant-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/gi, "<redacted>");
  return out;
}

const AUTH_HEADER_SECRET_RE = /\b(authorization\s*[:=]\s*(?:bearer|basic|token|digest)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)/gi;
const KEY_VALUE_SECRET_RE = /("?[A-Za-z0-9_.-]*(?:token|secret|api[_-]?key|apikey|password|passwd|authorization|credential|cookie|session[_-]?key)"?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)/gi;
const CLI_FLAG_SECRET_RE = /(--(?:[a-z0-9-]*-)?(?:token|secret|api-key|apikey|password|passwd|auth)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>]+)/gi;
const STANDALONE_SECRET_RE = new RegExp(
  String.raw`\b(?:sk-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|${["AI", "za"].join("")}[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b`,
  "g",
);

const LOCAL_PATHS = [
  /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*([^\\\s"'<>|]+)/g,
  /\b[A-Za-z]:\/(?:[^\s/"'<>|]+\/)*([^\s/"'<>|]+)/g,
  /(?<![\w:/.~])~?\/(?:[^\s/"'<>|]+\/)+([^\s/"'<>|]+)/g,
];

/** The folders of this machine say nothing to the reader; the file name is enough. */
export function withoutFolders(text) {
  return LOCAL_PATHS.reduce((shown, pattern) => shown.replace(pattern, "$1"), String(text ?? ""));
}

const PLAIN_URL_HOST = /^(?:[\w-]+(?:\.[\w-]+)+|(?:localhost|\d+(?:\.\d+){3})(?::\d+)?)(?=[/?#])/;

/** Leaves scheme and host of every URL, stripping credentials, paths, and query parameters. */
export function stripUrlDetails(value) {
  const paths = String(value ?? "").replace(/\bfile:\/\/(?:\/(?=[a-z]:)|(?=\/))/gi, "");
  return paths.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(\S*)/gi, (_, scheme, rest) => {
    const address = PLAIN_URL_HOST.test(rest) ? rest : rest.slice(rest.lastIndexOf("@") + 1);
    const host = /^[^/?#"'<>)]*/.exec(address)?.[0] ?? "";
    const tail = address.slice(/^[^"'<>)]*/.exec(address)?.[0].length ?? address.length);
    return scheme + host + stripUrlDetails(tail);
  });
}

/** For text whose author Domios does not know: also takes out what only looks like a credential. */
export function redactSecrets(value, secrets = []) {
  let out = redactText(value, secrets);
  out = out.replace(AUTH_HEADER_SECRET_RE, "$1<redacted>");
  out = out.replace(KEY_VALUE_SECRET_RE, "$1<redacted>");
  out = out.replace(CLI_FLAG_SECRET_RE, "$1<redacted>");
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, "$1<redacted>@");
  out = out.replace(STANDALONE_SECRET_RE, "<redacted>");
  return out;
}

export function makeRpcError(id, code, message, data, secrets = []) {
  const error = {
    code,
    message: redactText(message, secrets).slice(0, 1024),
  };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

export function makeRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

export function makeRpcRequest(id, method, params) {
  return { jsonrpc: "2.0", id, method, params };
}

export function makeRpcNotification(method, params) {
  return { jsonrpc: "2.0", method, params };
}

export class BoundedJsonRpcTransport {
  constructor(input, output, { maxLineBytes = MAX_INBOUND_LINE_BYTES, maxQueue = MAX_OUTBOUND_QUEUE, secrets = [] } = {}) {
    this.input = input;
    this.output = output;
    this.maxLineBytes = maxLineBytes;
    this.maxQueue = maxQueue;
    this.secrets = secrets;
    this.queue = [];
    this.draining = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.handlers = new Set();
    this.closeHandlers = new Set();
  }

  onMessage(fn) {
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }

  onClose(fn) {
    this.closeHandlers.add(fn);
    return () => this.closeHandlers.delete(fn);
  }

  start() {
    this.input.on("data", (chunk) => this.#onChunk(chunk));
    this.input.on("end", () => this.close("stdin_eof"));
    this.input.on("error", () => this.close("stdin_error"));
    this.output.on("error", () => this.close("stdout_error"));
    this.output.on("drain", () => this.#flush());
  }

  send(frame) {
    if (this.closed) return false;
    if (this.queue.length >= this.maxQueue) {
      return false;
    }
    const line = `${JSON.stringify(frame)}\n`;
    this.queue.push(line);
    this.#flush();
    return true;
  }

  #flush() {
    if (this.closed || this.draining) return;
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      const ok = this.output.write(next);
      if (!ok) {
        this.draining = true;
        this.output.once("drain", () => {
          this.draining = false;
          this.#flush();
        });
        return;
      }
    }
  }

  #onChunk(chunk) {
    if (this.closed) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const combined = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming;
    let start = 0;
    while (start < combined.length) {
      const nl = combined.indexOf(0x0a, start);
      if (nl === -1) {
        const remainder = combined.subarray(start);
        if (remainder.length > this.maxLineBytes) {
          this.buffer = Buffer.alloc(0);
          this.send(makeRpcError(null, RPC_ERROR.FRAME_TOO_LARGE, "Inbound JSON-RPC frame exceeded size limit", undefined, this.secrets));
          return;
        }
        this.buffer = Buffer.from(remainder);
        return;
      }
      const lineBuf = combined.subarray(start, nl);
      start = nl + 1;
      if (lineBuf.length > this.maxLineBytes) {
        this.send(makeRpcError(null, RPC_ERROR.FRAME_TOO_LARGE, "Inbound JSON-RPC frame exceeded size limit", undefined, this.secrets));
        continue;
      }
      const text = lineBuf.toString("utf8").trim();
      if (!text) continue;
      this.#dispatchLine(text);
    }
    this.buffer = Buffer.alloc(0);
  }

  #dispatchLine(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.send(makeRpcError(null, RPC_ERROR.PARSE_ERROR, "Malformed JSON-RPC frame", undefined, this.secrets));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.send(makeRpcError(null, RPC_ERROR.INVALID_REQUEST, "JSON-RPC frame must be an object", undefined, this.secrets));
      return;
    }
    for (const handler of this.handlers) {
      handler(parsed);
    }
  }

  close(reason = "closed") {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.buffer = Buffer.alloc(0);
    for (const handler of this.closeHandlers) {
      try {
        handler(reason);
      } catch {
        // Keep shutdown cleanup best-effort and bounded.
      }
    }
  }
}
