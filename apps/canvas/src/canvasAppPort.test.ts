import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocalArtifact } from "../../../packages/chat-ui/src/localArtifactLoader";
import { loadHtmlFile } from "../../../packages/chat-ui/src/htmlFileLoader";
import { leaseLocalMedia } from "../../../packages/chat-ui/src/blocks/mediaLease";
import {
  applyCanvasBoardOps,
  canvasApiUrl,
  editToBoardOp,
  installCanvasAppPorts,
  listCanvasBoards,
  loadCanvasBoard,
} from "./canvasAppPort";

describe("canvasAppPort", () => {
  let uninstall: (() => void) | null = null;

  afterEach(() => {
    uninstall?.();
    uninstall = null;
  });

  it("uses Mesh-safe relative ./api/... endpoints for every board, artifact, HTML, media, and SSE route", () => {
    const urls = [
      canvasApiUrl.boards(),
      canvasApiUrl.board("board/1"),
      canvasApiUrl.ops("board/1"),
      canvasApiUrl.events("board/1"),
      canvasApiUrl.artifact("board/1", "/work/a.png", "image"),
      canvasApiUrl.html("board/1", "/work/p.html"),
      canvasApiUrl.media("board/1", "/work/clip.mp4"),
    ];
    for (const url of urls) {
      expect(url.startsWith("./api/")).toBe(true);
      expect(url).not.toMatch(/^https?:\/\//i);
    }
  });

  it("asks a chat embed's board routes to resolve in the board's owner scope", () => {
    const previous = window.domios;
    window.domios = { isEmbed: true };
    try {
      expect(canvasApiUrl.board("b")).toBe("./api/boards/b?board_scope=owner");
      expect(canvasApiUrl.media("b", "/c.mp4")).toBe("./api/boards/b/media?path=%2Fc.mp4&board_scope=owner");
      expect(canvasApiUrl.boards()).toBe("./api/boards");
    } finally {
      window.domios = previous;
    }
    expect(canvasApiUrl.board("b")).toBe("./api/boards/b");
  });

  it("wires chat-ui artifact, HTML, and media lease loaders to relative ./api/boards/<id>/... ports", async () => {
    const requests: string[] = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("/artifact?")) {
        return new Response(JSON.stringify({ data: "data:image/png;base64,AA==", media_type: "image/png" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/html?")) {
        return new Response("<h1>Hello</h1>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    uninstall = installCanvasAppPorts(() => "main", fakeFetch);

    const img = await loadLocalArtifact("/work/shot.png", "image");
    expect(img).toEqual({ data: "data:image/png;base64,AA==", media_type: "image/png" });

    const html = await loadHtmlFile("/work/index.html");
    expect(html).toBe("<h1>Hello</h1>");

    const mediaUrl = await leaseLocalMedia(undefined, "/work/mesh.glb");
    expect(mediaUrl).toBe("./api/boards/main/media?path=%2Fwork%2Fmesh.glb");
    expect(requests).toEqual([
      "./api/boards/main/artifact?path=%2Fwork%2Fshot.png&kind=image",
      "./api/boards/main/html?path=%2Fwork%2Findex.html",
    ]);
  });

  it("lists boards, loads snapshots, translates edits to typed ops, and handles 409 conflicts cleanly", async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "./api/boards") {
        return new Response(JSON.stringify({ boards: [{ id: "b1", title: "Studio", revision: 3 }] }), { status: 200 });
      }
      if (url === "./api/boards/b1" && !init?.method) {
        return new Response(
          JSON.stringify({
            id: "b1",
            revision: 3,
            board: { format: "domios.canvas/2", title: "Studio", revision: 3, regions: [], items: [{ id: "n1", kind: "note", markdown: "Hi" }], views: [] },
          }),
          { status: 200 },
        );
      }
      if (url === "./api/boards/b1/ops") {
        return new Response(
          JSON.stringify({
            error: "revision_conflict",
            current_revision: 4,
            message: "Stale revision",
            board: { format: "domios.canvas/2", title: "Studio", revision: 4, regions: [], items: [{ id: "n1", kind: "note", markdown: "Latest" }], views: [] },
          }),
          { status: 409 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const boards = await listCanvasBoards(undefined, fakeFetch);
    expect(boards).toEqual([{ id: "b1", title: "Studio", revision: 3 }]);

    const loaded = await loadCanvasBoard("b1", undefined, fakeFetch);
    expect(loaded.revision).toBe(3);
    expect(loaded.board?.title).toBe("Studio");

    const op = editToBoardOp({ kind: "frame", id: "n1", frame: { x: 10, y: 20 } });
    expect(op).toEqual({ op: "move_item", id: "n1", x: 10, y: 20 });

    const conflict = await applyCanvasBoardOps("b1", 3, [op], undefined, fakeFetch);
    expect(conflict.status).toBe("conflict");
    if (conflict.status === "conflict") {
      expect(conflict.currentRevision).toBe(4);
      expect(conflict.board?.items[0]).toMatchObject({ id: "n1", markdown: "Latest" });
    }
  });
});
