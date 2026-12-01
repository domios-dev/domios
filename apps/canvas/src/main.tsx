import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { reconcileDsCanvas, type DsCanvas, type DsCanvasEdit } from "@codeterm/chat-core";
import { CanvasBoardSurface, clearMediaLeaseCache, readThemeVars, type CanvasEditor, type ThemeVars } from "@codeterm/chat-ui";
import {
  applyCanvasBoardOps,
  editToBoardOp,
  installCanvasAppPorts,
  listCanvasBoards,
  loadCanvasBoard,
  subscribeCanvasBoardEvents,
  type CanvasBoardSnapshot,
  type CanvasBoardSummary,
} from "./canvasAppPort";
import "./canvas.css";

interface DomiosThemeSnapshot {
  mode: "light" | "dark";
  theme: "light" | "dark";
  vars: Record<string, string>;
}

interface DomiosAppBridge {
  state?: unknown;
  ready?: () => void;
  setState?: (state: unknown) => void;
  getTheme?: () => DomiosThemeSnapshot;
  onTheme?: (cb: (theme: DomiosThemeSnapshot) => void) => () => void;
  onHandle?: (name: string, cb: (payload: unknown) => void) => () => void;
}

declare global {
  interface Window {
    domios?: DomiosAppBridge;
  }
}

function initialBoardPreference(): string | null {
  if (typeof window === "undefined") return null;
  const fromQuery = new URLSearchParams(window.location.search).get("board");
  if (fromQuery) return fromQuery;
  const saved = window.domios?.state;
  if (saved && typeof saved === "object" && "boardId" in saved && typeof (saved as { boardId?: unknown }).boardId === "string") {
    return (saved as { boardId: string }).boardId;
  }
  return null;
}

function useLiveDomiosTheme(): ThemeVars {
  const [theme, setTheme] = useState<ThemeVars>(() => readThemeVars());
  useEffect(() => {
    const refresh = () => setTheme(readThemeVars());
    const unsubscribe = window.domios?.onTheme?.(() => refresh());
    window.addEventListener("domios-theme-change", refresh);
    window.domios?.ready?.();
    refresh();
    return () => {
      unsubscribe?.();
      window.removeEventListener("domios-theme-change", refresh);
    };
  }, []);
  return theme;
}

function CanvasApp() {
  const theme = useLiveDomiosTheme();
  const [boards, setBoards] = useState<CanvasBoardSummary[]>([]);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(() => initialBoardPreference());
  const [board, setBoard] = useState<DsCanvas | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  const activeBoardIdRef = useRef<string | null>(activeBoardId);
  const revisionRef = useRef(revision);
  const holdCountRef = useRef(0);
  const heldSnapshotRef = useRef<CanvasBoardSnapshot | null>(null);
  const lastEditRef = useRef<DsCanvasEdit | null>(null);

  activeBoardIdRef.current = activeBoardId;
  revisionRef.current = revision;

  useLayoutEffect(() => installCanvasAppPorts(() => activeBoardIdRef.current), []);

  const applySnapshot = useCallback((snapshot: CanvasBoardSnapshot) => {
    if (holdCountRef.current > 0) {
      heldSnapshotRef.current = snapshot;
      return;
    }
    revisionRef.current = snapshot.revision;
    setRevision(snapshot.revision);
    if (snapshot.error) {
      setBoard(null);
      setErrorMessage(snapshot.error.message);
      return;
    }
    setErrorMessage(null);
    setBoard((previous) => (snapshot.board ? reconcileDsCanvas(previous, snapshot.board) : null));
  }, []);

  // Load board list on mount and listen to the `"board"` open handle for agent-driven board focus.
  useEffect(() => {
    const controller = new AbortController();
    void listCanvasBoards(controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setBoards(list);
        setActiveBoardId((current) => {
          if (current && list.some((entry) => entry.id === current)) return current;
          return list[0]?.id ?? current;
        });
        if (list.length === 0) setLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        setErrorMessage(error instanceof Error ? error.message : "Unable to load canvas boards.");
      });

    const unhandle = window.domios?.onHandle?.("board", (payload) => {
      if (payload && typeof payload === "object" && "boardId" in payload && typeof (payload as { boardId?: unknown }).boardId === "string") {
        setActiveBoardId((payload as { boardId: string }).boardId);
      } else if (payload && typeof payload === "object" && "board_id" in payload && typeof (payload as { board_id?: unknown }).board_id === "string") {
        setActiveBoardId((payload as { board_id: string }).board_id);
      }
    });

    return () => {
      controller.abort();
      unhandle?.();
    };
  }, []);

  // Persist active board id and subscribe to live SSE updates when active board changes.
  useEffect(() => {
    clearMediaLeaseCache();
    heldSnapshotRef.current = null;
    setSaveFailure(null);
    if (!activeBoardId) return;
    window.domios?.setState?.({ boardId: activeBoardId });
    const controller = new AbortController();
    setLoading(true);
    void loadCanvasBoard(activeBoardId, controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        applySnapshot(snapshot);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        setBoard(null);
        setErrorMessage(error instanceof Error ? error.message : "Unable to load canvas board.");
      });

    const unsubscribe = subscribeCanvasBoardEvents(activeBoardId, {
      onBoard: (snapshot) => {
        setLoading(false);
        applySnapshot(snapshot);
      },
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [activeBoardId, applySnapshot]);

  const sendEdit = useCallback(
    (edit: DsCanvasEdit): boolean => {
      const boardId = activeBoardIdRef.current;
      if (!boardId) return false;
      lastEditRef.current = edit;
      setSaveFailure(null);
      const op = editToBoardOp(edit);
      void applyCanvasBoardOps(boardId, revisionRef.current, [op]).then((result) => {
        if (activeBoardIdRef.current !== boardId) return;
        if (result.status === "ok") {
          revisionRef.current = result.revision;
          setRevision(result.revision);
          if (result.board) setBoard((previous) => reconcileDsCanvas(previous, result.board!));
          setSaveFailure(null);
        } else if (result.status === "conflict") {
          revisionRef.current = result.currentRevision;
          setRevision(result.currentRevision);
          if (result.board) setBoard((previous) => reconcileDsCanvas(previous, result.board!));
          setSaveFailure(result.message);
        } else {
          setSaveFailure(result.message);
        }
      });
      return true;
    },
    [],
  );

  const editor = useMemo<CanvasEditor | undefined>(
    () =>
      activeBoardId
        ? {
            commit: sendEdit,
            undo: () => false,
            redo: () => false,
            hold: () => {
              holdCountRef.current += 1;
              let released = false;
              return () => {
                if (released) return;
                released = true;
                holdCountRef.current = Math.max(0, holdCountRef.current - 1);
                if (holdCountRef.current === 0 && heldSnapshotRef.current) {
                  const next = heldSnapshotRef.current;
                  heldSnapshotRef.current = null;
                  applySnapshot(next);
                }
              };
            },
            retry: () => {
              if (lastEditRef.current) sendEdit(lastEditRef.current);
            },
            failure: saveFailure,
          }
        : undefined,
    [activeBoardId, applySnapshot, saveFailure, sendEdit],
  );

  const activeSummary = boards.find((entry) => entry.id === activeBoardId);
  const title = board?.title ?? activeSummary?.title ?? "Canvas";

  const boardSelector =
    boards.length > 1 ? (
      <select
        aria-label="Select canvas board"
        value={activeBoardId ?? ""}
        onChange={(event) => setActiveBoardId(event.target.value)}
        className="max-w-[24ch] truncate rounded border border-[var(--ct-border)] bg-[var(--ct-surface)] px-2 py-0.5 text-xs font-medium text-[var(--ct-fg)] outline-none focus-visible:border-[var(--ct-accent)]"
      >
        {boards.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.title}
          </option>
        ))}
      </select>
    ) : undefined;

  if (loading && !board && !errorMessage) {
    return (
      <div role="status" className="flex flex-1 items-center justify-center text-xs text-[var(--ct-muted-fg)]">
        Loading canvas…
      </div>
    );
  }

  if (errorMessage && !board) {
    return (
      <div role="status" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--ct-muted-fg)]">
        <p className="m-0 text-sm font-medium text-[var(--ct-fg)]">{errorMessage}</p>
      </div>
    );
  }

  if (!board) {
    return (
      <div role="status" className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-[var(--ct-muted-fg)]">
        <p className="m-0 text-sm font-medium text-[var(--ct-fg)]">No canvas board yet</p>
        <p className="m-0">Agents can create and populate boards in this workspace.</p>
      </div>
    );
  }

  return (
    <CanvasBoardSurface
      canvas={board}
      title={title}
      mode="app"
      cameraKey={activeBoardId ?? undefined}
      editor={editor}
      headerLeading={boardSelector}
      theme={theme}
    />
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <CanvasApp />
    </StrictMode>,
  );
}
