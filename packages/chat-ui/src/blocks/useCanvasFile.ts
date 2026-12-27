import { useEffect, useMemo, useRef, useState } from "react";
import { parseDsCanvasFile, reconcileDsCanvas, type DsCanvas, type DsCanvasParse } from "@codeterm/chat-core";
import { loadLocalArtifact } from "../localArtifactLoader";
import { localArtifactMemory, localArtifactMemoryKey } from "../localArtifactMemory";

export type CanvasFileRead = { status: "loading" } | { status: "ready" } | { status: "error"; reason: string; machineState?: boolean };

export interface CanvasFile {
  read: CanvasFileRead;
  text: string | null;
  parsed: DsCanvasParse | null;
  /** The parsed board, keeping unchanged item objects across reloads. */
  canvas: DsCanvas | null;
}

/** Reads a read-only `<ds-canvas src>` file through the local preview guard. */
export function useCanvasFile(path: string, tabId: string | undefined): CanvasFile {
  const memoryKey = localArtifactMemoryKey(path, "canvas", tabId);
  const remembered = localArtifactMemory.get(memoryKey);
  const [text, setText] = useState<string | null>(() => remembered?.data ?? null);
  const [read, setRead] = useState<CanvasFileRead>(() => (remembered ? { status: "ready" } : { status: "loading" }));

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const cached = localArtifactMemory.get(memoryKey);
    if (cached) {
      setText(cached.data);
      setRead({ status: "ready" });
    } else {
      setText(null);
      setRead({ status: "loading" });
    }
    void loadLocalArtifact(path, "canvas", tabId, undefined, controller.signal).then(
      (file) => {
        if (!alive) return;
        localArtifactMemory.set(memoryKey, file);
        setText(file.data);
        setRead({ status: "ready" });
      },
      (error: unknown) => {
        if (!alive) return;
        const machineState = Boolean(error && typeof error === "object" && "machineState" in error && (error as { machineState?: unknown }).machineState === true);
        setRead({ status: "error", reason: error instanceof Error ? error.message : String(error), ...(machineState ? { machineState: true } : {}) });
      },
    );
    return () => {
      alive = false;
      controller.abort();
    };
  }, [path, tabId, memoryKey]);

  const parsed = useMemo(() => (text === null ? null : parseDsCanvasFile(text)), [text]);
  const previous = useRef<DsCanvas | null>(null);
  const canvas = useMemo(() => {
    if (!parsed?.ok) return previous.current;
    const next = reconcileDsCanvas(previous.current, parsed.canvas);
    previous.current = next;
    return next;
  }, [parsed]);
  return { read, text, parsed, canvas };
}
