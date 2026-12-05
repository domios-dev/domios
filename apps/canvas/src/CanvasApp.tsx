import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CircleHelp } from "lucide-react";
import { reconcileDsCanvas, type DsCanvas, type DsCanvasEdit } from "@codeterm/chat-core";
import {
  CANVAS_GHOST_BUTTON,
  CanvasBoardSurface,
  clearMediaLeaseCache,
  isHandheldViewport,
  readThemeVars,
  type CanvasEditor,
  type ThemeVars,
} from "@codeterm/chat-ui";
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

export interface DomiosThemeSnapshot {
  mode: "light" | "dark";
  theme: "light" | "dark";
  vars: Record<string, string>;
}

export interface DomiosEmbedContext {
  mode: "embed";
  embedId?: string | null;
  view: string;
  params: Record<string, unknown>;
  readOnly?: boolean;
}

export interface DomiosAppBridge {
  state?: unknown;
  isEmbed?: boolean;
  embed?: DomiosEmbedContext | null;
  ready?: () => void;
  setState?: (state: unknown) => void;
  embedState?: (snapshot: { status?: string; progress?: number | null; summary?: string; thumbnailUrl?: string }) => void;
  openApp?: (slug: string, options: { object: string; handle?: string; payload?: unknown }) => Promise<{ ok: boolean }>;
  onEmbedInit?: (cb: (embed: DomiosEmbedContext) => void) => () => void;
  getTheme?: () => DomiosThemeSnapshot;
  onTheme?: (cb: (theme: DomiosThemeSnapshot) => void) => () => void;
  onHandle?: (name: string, cb: (payload: unknown) => void) => () => void;
}

declare global {
  interface Window {
    domios?: DomiosAppBridge;
  }
}

interface CanvasEmbedConfig {
  isEmbed: boolean;
  boardId: string | null;
  view: string | null;
  readOnly: boolean;
}

function readCanvasEmbedConfig(): CanvasEmbedConfig {
  if (typeof window === "undefined") {
    return { isEmbed: false, boardId: null, view: null, readOnly: false };
  }
  const bridgeEmbed = window.domios?.embed;
  const qp = new URLSearchParams(window.location.search);
  const pathEmbed = /\/embed\/board\/?$/.test(window.location.pathname || "");
  const isEmbed = Boolean(window.domios?.isEmbed || bridgeEmbed || qp.get("embed") === "board" || pathEmbed);
  let params: Record<string, unknown> = bridgeEmbed?.params ?? {};
  if (Object.keys(params).length === 0) {
    const rawParams = qp.get("params");
    if (rawParams) {
      try {
        const parsed: unknown = JSON.parse(rawParams);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          params = parsed as Record<string, unknown>;
        }
      } catch {
        params = {};
      }
    }
  }
  const boardId = typeof params.boardId === "string" && params.boardId.trim() ? params.boardId.trim() : null;
  const view = typeof params.view === "string" && params.view.trim()
    ? params.view.trim()
    : typeof params.region === "string" && params.region.trim()
      ? params.region.trim()
      : null;
  return {
    isEmbed,
    boardId,
    view,
    readOnly: bridgeEmbed?.readOnly === true,
  };
}

function initialBoardPreference(embed: CanvasEmbedConfig): string | null {
  if (embed.boardId) return embed.boardId;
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

function CanvasHelpButton() {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.code === "Escape" || event.key === "Escape") {
        setOpen(false);
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative flex items-center">
      <button
        type="button"
        className={CANVAS_GHOST_BUTTON}
        aria-label="Canvas help"
        aria-expanded={open}
        title="Canvas help"
        onClick={() => setOpen((prev) => !prev)}
      >
        <CircleHelp size={13} aria-hidden />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Canvas shortcuts and collaboration"
          data-canvas-help-popover=""
          className="absolute right-0 top-full z-30 mt-1.5 w-72 rounded-lg border border-[var(--ct-border)] p-3 text-left text-xs shadow-lg"
          style={{ background: "var(--ct-surface)", color: "var(--ct-fg)" }}
        >
          <p className="m-0 mb-2 font-medium text-[var(--ct-fg)]">Canvas (`domios.canvas/2`)</p>
          <ul className="m-0 list-disc space-y-1 pl-4 text-[11px] text-[var(--ct-muted-fg)]">
            <li>Drag empty space to marquee-select, or switch to Hand (H) / hold Space to pan; wheel or pinch to zoom.</li>
            <li>Use the pager arrows to jump between views and agent regions.</li>
            <li>Drag items to move, drag the corner handle to resize, or double-click a note to edit.</li>
            <li>Agents claim regions and push live updates without shifting your camera.</li>
          </ul>
        </div>
      )}
    </div>
  );
}

export interface CanvasAppProps {
  fetchImpl?: typeof fetch;
  EventSourceCtor?: typeof EventSource;
}

export function CanvasApp({ fetchImpl = fetch, EventSourceCtor }: CanvasAppProps) {
  const theme = useLiveDomiosTheme();
  const [embedConfig, setEmbedConfig] = useState<CanvasEmbedConfig>(() => readCanvasEmbedConfig());
  const [boards, setBoards] = useState<CanvasBoardSummary[]>([]);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(() => initialBoardPreference(embedConfig));
  const [board, setBoard] = useState<DsCanvas | null>(null);
  const [revision, setRevision] = useState(0);
  // The board on screen trails the selection while the next one loads.
  const [shownBoardId, setShownBoardId] = useState<string | null>(null);
  const [handheld] = useState(isHandheldViewport);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  const activeBoardIdRef = useRef<string | null>(activeBoardId);
  const revisionRef = useRef(revision);
  const holdCountRef = useRef(0);
  const heldSnapshotRef = useRef<CanvasBoardSnapshot | null>(null);
  const lastEditsRef = useRef<readonly DsCanvasEdit[] | null>(null);

  activeBoardIdRef.current = activeBoardId;
  revisionRef.current = revision;
  // An embed names its board, which may live outside this instance's list.
  const pinnedBoardRef = useRef<string | null>(null);
  pinnedBoardRef.current = embedConfig.isEmbed ? embedConfig.boardId : null;

  useLayoutEffect(() => installCanvasAppPorts(() => activeBoardIdRef.current, fetchImpl), [fetchImpl]);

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
    setShownBoardId(activeBoardIdRef.current);
    setBoard((previous) => (snapshot.board ? reconcileDsCanvas(previous, snapshot.board) : null));
  }, []);

  // Load board list on mount and listen to the `"board"` open handle for agent-driven board focus.
  useEffect(() => {
    const controller = new AbortController();
    void listCanvasBoards(controller.signal, fetchImpl)
      .then((list) => {
        if (controller.signal.aborted) return;
        setBoards(list);
        if (pinnedBoardRef.current) return;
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

    const EventSourceClass = EventSourceCtor ?? (typeof EventSource === "function" ? EventSource : undefined);
    const listEvents = EventSourceClass ? new EventSourceClass("./api/board-list-events") : null;
    const refreshBoards = () => {
      void listCanvasBoards(controller.signal, fetchImpl).then((list) => {
        if (controller.signal.aborted) return;
        setBoards(list);
        if (pinnedBoardRef.current) return;
        setActiveBoardId((current) => current && list.some((entry) => entry.id === current) ? current : list[0]?.id ?? null);
        if (list.length === 0) {
          setBoard(null);
          setLoading(false);
        }
      }).catch(() => undefined);
    };
    listEvents?.addEventListener("boards", refreshBoards);
    listEvents?.addEventListener("open", refreshBoards);

    // A reused instance is asked for boards created after its list was loaded.
    const showBoard = (boardId: string) => {
      setActiveBoardId(boardId);
      void listCanvasBoards(controller.signal, fetchImpl)
        .then((list) => {
          if (!controller.signal.aborted) setBoards(list);
        })
        .catch(() => undefined);
    };

    const unhandle = window.domios?.onHandle?.("board", (payload) => {
      if (payload && typeof payload === "object" && "boardId" in payload && typeof (payload as { boardId?: unknown }).boardId === "string") {
        showBoard((payload as { boardId: string }).boardId);
      } else if (payload && typeof payload === "object" && "board_id" in payload && typeof (payload as { board_id?: unknown }).board_id === "string") {
        showBoard((payload as { board_id: string }).board_id);
      }
    });

    const unopen = window.domios?.onHandle?.("open", (payload) => {
      if (payload && typeof payload === "object" && "object" in payload && typeof (payload as { object?: unknown }).object === "string") {
        const target = (payload as { object: string }).object.trim();
        if (target) showBoard(target);
      }
    });

    const unembed = window.domios?.onEmbedInit?.((nextEmbed) => {
      const nextBoardId = typeof nextEmbed.params?.boardId === "string" && nextEmbed.params.boardId.trim()
        ? nextEmbed.params.boardId.trim()
        : null;
      const nextView = typeof nextEmbed.params?.view === "string" && nextEmbed.params.view.trim()
        ? nextEmbed.params.view.trim()
        : typeof nextEmbed.params?.region === "string" && nextEmbed.params.region.trim()
          ? nextEmbed.params.region.trim()
          : null;
      setEmbedConfig({
        isEmbed: true,
        boardId: nextBoardId,
        view: nextView,
        readOnly: nextEmbed.readOnly === true,
      });
      if (nextBoardId) setActiveBoardId(nextBoardId);
    });

    return () => {
      controller.abort();
      listEvents?.close();
      unhandle?.();
      unopen?.();
      unembed?.();
    };
  }, [fetchImpl, EventSourceCtor]);

  // Persist active board id and subscribe to live SSE updates when active board changes.
  useEffect(() => {
    clearMediaLeaseCache();
    heldSnapshotRef.current = null;
    setSaveFailure(null);
    if (!activeBoardId) return;
    window.domios?.setState?.({ boardId: activeBoardId });
    const controller = new AbortController();
    setLoading(true);
    void loadCanvasBoard(activeBoardId, controller.signal, fetchImpl)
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

    const unsubscribe = subscribeCanvasBoardEvents(
      activeBoardId,
      {
        onBoard: (snapshot) => {
          setLoading(false);
          applySnapshot(snapshot);
        },
      },
      EventSourceCtor,
    );
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [activeBoardId, applySnapshot, fetchImpl, EventSourceCtor]);

  const sendEdits = useCallback(
    (edits: readonly DsCanvasEdit[]): boolean => {
      const boardId = activeBoardIdRef.current;
      if (!boardId || edits.length === 0) return false;
      lastEditsRef.current = edits;
      setSaveFailure(null);
      const ops = edits.map(editToBoardOp);
      void applyCanvasBoardOps(boardId, revisionRef.current, ops, undefined, fetchImpl).then((result) => {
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
    [fetchImpl],
  );

  const sendEdit = useCallback((edit: DsCanvasEdit): boolean => sendEdits([edit]), [sendEdits]);

  const editor = useMemo<CanvasEditor | undefined>(
    () =>
      activeBoardId
        ? {
            commit: sendEdit,
            commitBatch: sendEdits,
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
              if (lastEditsRef.current) sendEdits(lastEditsRef.current);
            },
            failure: saveFailure,
          }
        : undefined,
    [activeBoardId, applySnapshot, saveFailure, sendEdit, sendEdits],
  );

  const activeSummary = boards.find((entry) => entry.id === activeBoardId);
  const title = board?.title ?? activeSummary?.title ?? "Canvas";

  useEffect(() => {
    if (!embedConfig.isEmbed || !board) return;
    window.domios?.embedState?.({
      status: `${title} · ${board.items.length} item${board.items.length === 1 ? "" : "s"}`,
      summary: embedConfig.view ? `View: ${embedConfig.view}` : `Revision ${revision}`,
    });
  }, [board, embedConfig.isEmbed, embedConfig.view, revision, title]);

  const boardSelector =
    !embedConfig.isEmbed && boards.length > 1 ? (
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
      <div role="status" data-canvas-app-error="" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--ct-muted-fg)]">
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
      key={handheld ? shownBoardId : undefined}
      canvas={board}
      title={title}
      mode="app"
      showHeaderIcon={embedConfig.isEmbed}
      cameraKey={(handheld ? shownBoardId : activeBoardId) ?? undefined}
      memoryKey={handheld && shownBoardId ? [window.domios?.embed?.embedId ?? "", shownBoardId, embedConfig.view ?? ""].join("\0") : undefined}
      editor={embedConfig.readOnly ? undefined : editor}
      headerLeading={boardSelector}
      headerActions={
        embedConfig.isEmbed && activeBoardId && !embedConfig.readOnly ? (
          <button
            type="button"
            className={CANVAS_GHOST_BUTTON}
            onClick={() => void window.domios?.openApp?.("canvas", { object: activeBoardId })}
          >
            Open in Canvas
          </button>
        ) : (
          <CanvasHelpButton />
        )
      }
      theme={theme}
    />
  );
}
