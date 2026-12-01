import { parseDsCanvasFile, type DsCanvas, type DsCanvasEdit } from "@codeterm/chat-core";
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
  updated_at?: number;
}

export interface CanvasBoardSnapshot {
  id: string;
  revision: number;
  board: DsCanvas | null;
  error?: { code?: string; message: string };
}

export type CanvasBoardOp =
  | { op: "add_item"; item: Record<string, unknown>; index?: number }
  | { op: "move_item"; id: string; x?: number | null; y?: number | null; w?: number | null; h?: number | null }
  | { op: "update_item"; id: string; markdown?: string; title?: string }
  | { op: "remove_item"; id: string };

export type CanvasBoardOpsResult =
  | { status: "ok"; revision: number; board: DsCanvas | null }
  | { status: "conflict"; currentRevision: number; board: DsCanvas | null; message: string }
  | { status: "error"; statusCode: number; code?: string; message: string };

const enc = (value: string) => encodeURIComponent(value);

/** Mesh-safe relative URL helpers: every request stays on the app's own isolated origin. */
export const canvasApiUrl = {
  boards: () => "./api/boards",
  board: (boardId: string) => `./api/boards/${enc(boardId)}`,
  ops: (boardId: string) => `./api/boards/${enc(boardId)}/ops`,
  events: (boardId: string) => `./api/boards/${enc(boardId)}/events`,
  artifact: (boardId: string, path: string, kind: LocalArtifactKind | "image-original") =>
    `./api/boards/${enc(boardId)}/artifact?path=${enc(path)}&kind=${enc(kind)}`,
  html: (boardId: string, path: string) => `./api/boards/${enc(boardId)}/html?path=${enc(path)}`,
  media: (boardId: string, path: string) => `./api/boards/${enc(boardId)}/media?path=${enc(path)}`,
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
      if (typeof parsed.message === "string" && parsed.message) {
        return { code: typeof parsed.error === "string" ? parsed.error : undefined, message: parsed.message };
      }
      if (typeof parsed.error === "string" && parsed.error) {
        return { code: parsed.error, message: parsed.error };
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

/** Normalizes either a `{ id, revision, board }` envelope or a raw canvas JSON payload. */
export function normalizeBoardSnapshot(boardId: string, payload: unknown): CanvasBoardSnapshot {
  if (typeof payload === "string") {
    const parsed = parseDsCanvasFile(payload);
    return parsed.ok
      ? { id: boardId, revision: 0, board: parsed.canvas }
      : { id: boardId, revision: 0, board: null, error: { code: "invalid_board", message: parsed.reason } };
  }
  if (!isRecord(payload)) {
    return { id: boardId, revision: 0, board: null, error: { code: "invalid_board", message: "Board response is not an object." } };
  }
  const id = typeof payload.id === "string" && payload.id ? payload.id : boardId;
  const revision = typeof payload.revision === "number" && Number.isFinite(payload.revision) ? payload.revision : 0;
  if (typeof payload.error === "string" || isRecord(payload.error)) {
    const errObj = isRecord(payload.error) ? payload.error : undefined;
    const message =
      (typeof payload.message === "string" && payload.message) ||
      (typeof errObj?.message === "string" && errObj.message) ||
      (typeof payload.error === "string" ? payload.error : "Unable to load canvas board.");
    const code = typeof payload.error === "string" ? payload.error : typeof errObj?.code === "string" ? errObj.code : undefined;
    return { id, revision, board: null, error: { code, message } };
  }
  const candidate = payload.board !== undefined ? payload.board : payload;
  if (typeof candidate === "string") {
    const parsed = parseDsCanvasFile(candidate);
    return parsed.ok
      ? { id, revision, board: parsed.canvas }
      : { id, revision, board: null, error: { code: "invalid_board", message: parsed.reason } };
  }
  if (isRecord(candidate) && Array.isArray(candidate.items)) {
    const views = Array.isArray(candidate.views) ? candidate.views : [];
    const board: DsCanvas = {
      ...(typeof candidate.title === "string" ? { title: candidate.title } : {}),
      items: candidate.items as DsCanvas["items"],
      views: views as DsCanvas["views"],
    };
    return { id, revision, board };
  }
  return { id, revision, board: null, error: { code: "invalid_board", message: "Board response is missing items." } };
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
      ...(typeof entry.updated_at === "number" ? { updated_at: entry.updated_at } : {}),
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
  const payload = (await response.json()) as unknown;
  return normalizeBoardSnapshot(boardId, payload);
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
