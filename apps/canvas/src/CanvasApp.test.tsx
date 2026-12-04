import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DS_CANVAS_OLD_FORMAT_MESSAGE } from "@codeterm/chat-core";
import { CanvasApp } from "./CanvasApp";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

describe("CanvasApp", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("refuses domios.canvas/1, unknown versions, missing format, and malformed JSON calmly without crashing", async () => {
    const cases: { name: string; response: () => Response }[] = [
      {
        name: "server 422 old_format",
        response: () =>
          new Response(
            JSON.stringify({ error: "old_format", message: DS_CANVAS_OLD_FORMAT_MESSAGE }),
            { status: 422, headers: { "content-type": "application/json" } },
          ),
      },
      {
        name: "legacy domios.canvas/1 body",
        response: () =>
          new Response(
            JSON.stringify({
              id: "b1",
              revision: 0,
              board: { format: "domios.canvas/1", title: "Legacy", items: [{ id: "n1", kind: "note", markdown: "old" }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
      {
        name: "unknown domios.canvas/99 body",
        response: () =>
          new Response(
            JSON.stringify({
              id: "b1",
              revision: 0,
              board: { format: "domios.canvas/99", items: [{ id: "n1", kind: "note", markdown: "future" }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
      {
        name: "missing format header",
        response: () =>
          new Response(
            JSON.stringify({ id: "b1", revision: 0, board: { items: [{ id: "n1", kind: "note", markdown: "none" }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
      {
        name: "malformed JSON",
        response: () => new Response("{not-valid-json", { status: 200, headers: { "content-type": "application/json" } }),
      },
    ];

    for (const entry of cases) {
      const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "./api/boards") {
          return new Response(JSON.stringify({ boards: [{ id: "b1", title: "Board", unreadable: true }] }), { status: 200 });
        }
        return entry.response();
      }) as unknown as typeof fetch;

      await act(async () => {
        root.render(<CanvasApp fetchImpl={fakeFetch} EventSourceCtor={undefined} />);
      });
      await settle();

      const errEl = host.querySelector("[data-canvas-app-error]");
      expect(errEl?.textContent, entry.name).toBe(DS_CANVAS_OLD_FORMAT_MESSAGE);

      await act(async () => {
        root.render(<div />);
      });
    }
  });

  it("renders v2 regions, author attribution, and toggles the quiet in-app help popover", async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "./api/boards") {
        return new Response(JSON.stringify({ boards: [{ id: "b1", title: "Collab", revision: 2 }] }), { status: 200 });
      }
      if (url.split("?")[0] === "./api/boards/b1") {
        return new Response(
          JSON.stringify({
            id: "b1",
            revision: 2,
            board: {
              format: "domios.canvas/2",
              title: "Collab",
              revision: 2,
              regions: [{ id: "r-api", name: "API", owner_label: "Milo", x: 0, y: 0, w: 640, h: 420 }],
              items: [{ id: "n1", kind: "note", markdown: "Ready", x: 24, y: 48, w: 320, h: 160, region: "r-api", author: { label: "Milo" } }],
              views: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(<CanvasApp fetchImpl={fakeFetch} EventSourceCtor={undefined} />);
    });
    await settle();

    expect(host.querySelector("[data-canvas-region='r-api']")?.textContent).toContain("API");
    expect(host.querySelector("[data-canvas-region='r-api']")?.textContent).toContain("Milo");
    expect(host.querySelector("[data-canvas-item-author='Milo']")?.textContent).toBe("Milo");
    expect(host.querySelector("header [data-canvas-header-icon]")).toBeNull();

    const helpBtn = host.querySelector<HTMLButtonElement>("button[aria-label='Canvas help']");
    expect(helpBtn).not.toBeNull();
    expect(host.querySelector("[data-canvas-help-popover]")).toBeNull();

    await act(async () => {
      helpBtn?.click();
    });
    expect(host.querySelector("[data-canvas-help-popover]")?.textContent).toContain("domios.canvas/2");

    await act(async () => {
      helpBtn?.click();
    });
    expect(host.querySelector("[data-canvas-help-popover]")).toBeNull();

    // Inline embed view shows the Canvas glyph in the board header.
    const prevDomios = window.domios;
    window.domios = { isEmbed: true };
    try {
      await act(async () => {
        root.render(<div />);
      });
      await act(async () => {
        root.render(<CanvasApp fetchImpl={fakeFetch} EventSourceCtor={undefined} />);
      });
      await settle();
      expect(host.querySelector("header [data-canvas-header-icon]")).not.toBeNull();
    } finally {
      window.domios = prevDomios;
    }
  });

  it("switches a running app to a board created after load and lists it in the selector", async () => {
    const boards = [{ id: "b1", title: "First", revision: 0 }];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "./api/boards") return new Response(JSON.stringify({ boards }), { status: 200 });
      const id = url.split("/").pop()!;
      return new Response(
        JSON.stringify({ id, revision: 0, board: { format: "domios.canvas/2", title: id, revision: 0, regions: [], items: [], views: [] } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const handlers = new Map<string, (payload: unknown) => void>();
    const prevDomios = window.domios;
    window.domios = {
      onHandle: (name, cb) => {
        handlers.set(name, cb);
        return () => handlers.delete(name);
      },
    };
    try {
      await act(async () => {
        root.render(<CanvasApp fetchImpl={fakeFetch} EventSourceCtor={undefined} />);
      });
      await settle();

      boards.push({ id: "b2", title: "Second", revision: 0 });
      await act(async () => {
        handlers.get("open")?.({ object: "b2" });
      });
      await settle();

      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Select canvas board"]');
      expect(select?.value).toBe("b2");
      expect([...(select?.options ?? [])].map((option) => option.value)).toEqual(["b1", "b2"]);
    } finally {
      await act(async () => {
        root.render(<div />);
      });
      window.domios = prevDomios;
    }
  });
});
