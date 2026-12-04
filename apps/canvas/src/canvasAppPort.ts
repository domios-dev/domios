import {
  DS_CANVAS_FILE_FORMAT,
  DS_CANVAS_OLD_FORMAT_MESSAGE,
  parseDsCanvasFile,
  type DsCanvas,
  type DsCanvasEdit,
} from "@codeterm/chat-core";
import {
  clearMediaLeaseCache,
  configureHtmlFileLoader,
  configureLocalArtifactLoader,
  configureMediaLeaseLoader,
  type LocalArtifactKind,
  type LocalPreviewFile,
} from "@codeterm/chat-ui";

export interface CanvasBoardSummary {
  id: string;
  title: string;
  revision?: number;
  item_count?: number;
  region_count?: number;
  updated_at?: number;
  unreadable?: boolean;
}

export interface CanvasBoardSnapshot {
  id: string;
  revision: number;
  board: DsCanvas | null;
  error?: { code?: string; message: string };
}

export type CanvasBoardOp =
  | { op: "add_item"; item: Record<string, unknown>; index?: number; region?: string }
  | { op: "move_item"; id: string; x?: number | null; y?: number | null; w?: number | null; h?: number | null; region?: string | null }
  | { op: "update_item"; id: string; markdown?: string; html?: string; title?: string | null; region?: string | null }
  | { op: "remove_item"; id: string };

export type CanvasBoardOpsResult =
  | { status: "ok"; revision: number; board: DsCanvas | null }
  | { status: "conflict"; currentRevision: number; board: DsCanvas | null; message: string }
  | { status: "error"; statusCode: number; code?: string; message: string };

const enc = (value: string) => encodeURIComponent(value);

function isBoardEmbedPage(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.domios?.isEmbed || window.domios?.embed)
    || new URLSearchParams(window.location.search).get("embed") === "board";
}

/** A chat embed runs on whichever instance the chat sees, so its board resolves in the owner scope. */
function boardUrl(boardId: string, suffix = "", query = ""): string {
  const params = [query, isBoardEmbedPage() ? "board_scope=owner" : ""].filter(Boolean).join("&");
  return `./api/boards/${enc(boardId)}${suffix}${params ? `?${params}` : ""}`;
}

/** Mesh-safe relative URL helpers: every request stays on the app's own isolated origin. */
export const canvasApiUrl = {
  boards: () => "./api/boards",
  board: (boardId: string) => boardUrl(boardId),
  ops: (boardId: string) => boardUrl(boardId, "/ops"),
  events: (boardId: string) => boardUrl(boardId, "/events"),
  artifact: (boardId: string, path: string, kind: LocalArtifactKind | "image-original") =>
    boardUrl(boardId, "/artifact", `path=${enc(path)}&kind=${enc(kind)}`),
  html: (boardId: string, path: string) => boardUrl(boardId, "/html", `path=${enc(path)}`),
  media: (boardId: string, path: string) => boardUrl(boardId, "/media", `path=${enc(path)}`),
};

function requireBoardId(boardId: string | null): string {
  if (!boardId) throw new Error("No active canvas board is selected.");
  return boardId;
}

async function readErrorMessage(response: Response): Promise<{ code?: string; message: string }> {
  const text = await response.text().catch(() => "");
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      const code = typeof parsed.error === "string" ? parsed.error : undefined;
      if (code === "old_format" || code === "malformed" || code === "malformed_board") {
        return { code, message: DS_CANVAS_OLD_FORMAT_MESSAGE };
      }
      if (typeof parsed.message === "string" && parsed.message) {
        return { code, message: parsed.message };
      }
      if (code) {
        return { code, message: code };
      }
    } catch {
      return { message: text };
    }
  }
  return { message: `Request failed with HTTP ${response.status}.` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseV2Object(candidate: Record<string, unknown>): ReturnType<typeof parseDsCanvasFile> {
  if (typeof candidate.format !== "string") {
    return {
      ok: false,
      kind: "old_format",
      reason: `A canvas file starts with "format": "${DS_CANVAS_FILE_FORMAT}" as its first field.`,
    };
  }
  const ordered: Record<string, unknown> = { format: candidate.format };
  for (const [key, value] of Object.entries(candidate)) {
    if (key !== "format") ordered[key] = value;
  }
  return parseDsCanvasFile(JSON.stringify(ordered));
}

function parseErrorToSnapshot(
  boardId: string,
  revision: number,
  parsed: Extract<ReturnType<typeof parseDsCanvasFile>, { ok: false }>,
): CanvasBoardSnapshot {
  const message =
    parsed.kind === "old_format" || parsed.kind === "malformed"
      ? DS_CANVAS_OLD_FORMAT_MESSAGE
      : parsed.reason;
  return { id: boardId, revision, board: null, error: { code: parsed.kind, message } };
}

/** Normalizes either a `{ id, revision, board }` envelope or a raw `domios.canvas/2` payload; refuses v1/malformed calmly. */
export function normalizeBoardSnapshot(boardId: string, payload: unknown): CanvasBoardSnapshot {
  if (typeof payload === "string") {
    const parsed = parseDsCanvasFile(payload);
    return parsed.ok
      ? { id: boardId, revision: parsed.canvas.revision, board: parsed.canvas }
      : parseErrorToSnapshot(boardId, 0, parsed);
  }
  if (!isRecord(payload)) {
    return {
      id: boardId,
      revision: 0,
      board: null,
      error: { code: "malformed", message: DS_CANVAS_OLD_FORMAT_MESSAGE },
    };
  }
  const id = typeof payload.id === "string" && payload.id ? payload.id : boardId;
  const revision = typeof payload.revision === "number" && Number.isFinite(payload.revision) ? payload.revision : 0;
  if (typeof payload.error === "string" || isRecord(payload.error)) {
    const errObj = isRecord(payload.error) ? payload.error : undefined;
    const code =
      typeof payload.error === "string"
        ? payload.error
        : typeof errObj?.code === "string"
          ? errObj.code
          : undefined;
    const isOld = code === "old_format" || code === "malformed" || code === "malformed_board";
    const message = isOld
      ? DS_CANVAS_OLD_FORMAT_MESSAGE
      : (typeof payload.message === "string" && payload.message) ||
        (typeof errObj?.message === "string" && errObj.message) ||
        (typeof payload.error === "string" ? payload.error : "Unable to load canvas board.");
    return { id, revision, board: null, error: { code, message } };
  }
  const candidate = payload.board !== undefined ? payload.board : payload;
  if (typeof candidate === "string") {
    const parsed = parseDsCanvasFile(candidate);
    return parsed.ok
      ? { id, revision: revision || parsed.canvas.revision, board: parsed.canvas }
      : parseErrorToSnapshot(id, revision, parsed);
  }
  if (isRecord(candidate)) {
    const parsed = parseV2Object(candidate);
    if (!parsed.ok) return parseErrorToSnapshot(id, revision, parsed);
    const effectiveRevision = typeof payload.revision === "number" ? payload.revision : parsed.canvas.revision;
    return { id, revision: effectiveRevision, board: { ...parsed.canvas, revision: effectiveRevision } };
  }
  return {
    id,
    revision,
    board: null,
    error: { code: "malformed", message: DS_CANVAS_OLD_FORMAT_MESSAGE },
  };
}

export function editToBoardOp(edit: DsCanvasEdit): CanvasBoardOp {
  switch (edit.kind) {
    case "frame":
      return { op: "move_item", id: edit.id, ...edit.frame };
    case "text":
      return { op: "update_item", id: edit.id, markdown: edit.markdown };
    case "delete":
      return { op: "remove_item", id: edit.id };
    case "insert":
      return { op: "add_item", index: edit.index, item: edit.item };
  }
}

export async function listCanvasBoards(signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<CanvasBoardSummary[]> {
  const response = await fetchImpl(canvasApiUrl.boards(), {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    const err = await readErrorMessage(response);
    throw new Error(err.message);
  }
  const data = (await response.json()) as unknown;
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.boards)
      ? data.boards
      : [];
  return list
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.id === "string" && entry.id.length > 0)
    .map((entry) => ({
      id: entry.id as string,
      title: typeof entry.title === "string" && entry.title.trim() ? entry.title : (entry.id as string),
      ...(typeof entry.revision === "number" ? { revision: entry.revision } : {}),
      ...(typeof entry.item_count === "number" ? { item_count: entry.item_count } : {}),
      ...(typeof entry.region_count === "number" ? { region_count: entry.region_count } : {}),
      ...(typeof entry.updated_at === "number" ? { updated_at: entry.updated_at } : {}),
      ...(entry.unreadable === true ? { unreadable: true } : {}),
    }));
}

export async function loadCanvasBoard(boardId: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<CanvasBoardSnapshot> {
  const response = await fetchImpl(canvasApiUrl.board(boardId), {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    const err = await readErrorMessage(response);
    return { id: boardId, revision: 0, board: null, error: err };
  }
  const rawText = await response.text();
  try {
    const payload = JSON.parse(rawText) as unknown;
    return normalizeBoardSnapshot(boardId, payload);
  } catch {
    return {
      id: boardId,
      revision: 0,
      board: null,
      error: { code: "malformed", message: DS_CANVAS_OLD_FORMAT_MESSAGE },
    };
  }
}

export async function applyCanvasBoardOps(
  boardId: string,
  expectedRevision: number,
  ops: readonly CanvasBoardOp[],
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<CanvasBoardOpsResult> {
  const response = await fetchImpl(canvasApiUrl.ops(boardId), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "If-Match": `"${expectedRevision}"`,
    },
    body: JSON.stringify({ expected_revision: expectedRevision, ops }),
    signal,
  });
  if (response.status === 409) {
    const raw = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const currentRevision = typeof raw.current_revision === "number" ? raw.current_revision : expectedRevision;
    const latest = raw.board !== undefined ? normalizeBoardSnapshot(boardId, { id: boardId, revision: currentRevision, board: raw.board }).board : null;
    const message = typeof raw.message === "string" && raw.message ? raw.message : "Board changed while saving.";
    return { status: "conflict", currentRevision, board: latest, message };
  }
  if (!response.ok) {
    const err = await readErrorMessage(response);
    return { status: "error", statusCode: response.status, code: err.code, message: err.message };
  }
  const payload = (await response.json()) as unknown;
  const snapshot = normalizeBoardSnapshot(boardId, payload);
  return { status: "ok", revision: snapshot.revision, board: snapshot.board };
}

export function subscribeCanvasBoardEvents(
  boardId: string,
  callbacks: { onBoard: (snapshot: CanvasBoardSnapshot) => void; onError?: () => void },
  EventSourceCtor: typeof EventSource | undefined = typeof EventSource === "function" ? EventSource : undefined,
): () => void {
  if (!EventSourceCtor) return () => {};
  const source = new EventSourceCtor(canvasApiUrl.events(boardId));
  const handle = (event: MessageEvent) => {
    if (typeof event.data !== "string" || !event.data) return;
    try {
      const parsed = JSON.parse(event.data) as unknown;
      callbacks.onBoard(normalizeBoardSnapshot(boardId, parsed));
    } catch {
      // Ignore non-JSON heartbeat/comment frames.
    }
  };
  source.addEventListener("board", handle as EventListener);
  source.addEventListener("message", handle as EventListener);
  if (callbacks.onError) {
    source.addEventListener("error", () => callbacks.onError?.());
  }
  return () => {
    source.removeEventListener("board", handle as EventListener);
    source.removeEventListener("message", handle as EventListener);
    source.close();
  };
}

/** Wires `@codeterm/chat-ui` preview/HTML/media ports to Mesh-safe `./api/boards/<id>/...` endpoints. */
export function installCanvasAppPorts(
  getBoardId: () => string | null,
  fetchImpl: typeof fetch = fetch,
): () => void {
  configureLocalArtifactLoader(async (path, kind): Promise<LocalPreviewFile> => {
    const boardId = requireBoardId(getBoardId());
    const response = await fetchImpl(canvasApiUrl.artifact(boardId, path, kind), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) {
      const err = await readErrorMessage(response);
      throw new Error(err.message);
    }
    return (await response.json()) as LocalPreviewFile;
  });

  configureHtmlFileLoader(async (path): Promise<string> => {
    const boardId = requireBoardId(getBoardId());
    const response = await fetchImpl(canvasApiUrl.html(boardId, path), {
      cache: "no-store",
    });
    if (!response.ok) {
      const err = await readErrorMessage(response);
      throw new Error(err.message);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = (await response.json()) as { data?: string };
      return typeof body.data === "string" ? body.data : "";
    }
    return await response.text();
  });

  configureMediaLeaseLoader(async (_tabId, path): Promise<string> => {
    const boardId = requireBoardId(getBoardId());
    return canvasApiUrl.media(boardId, path);
  });

  return () => {
    configureLocalArtifactLoader(null);
    configureHtmlFileLoader(null);
    configureMediaLeaseLoader(null);
    clearMediaLeaseCache();
  };
}
