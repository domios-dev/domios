import assert from "node:assert/strict";
import test from "node:test";
import {
  DS_CANVAS_FILE_FORMAT,
  DS_CANVAS_OLD_FORMAT_MESSAGE,
  isDsCanvasFilePath,
  nextDsCanvasNoteId,
  parseDsCanvasFile,
  reconcileDsCanvas,
} from "./dsCanvas";

const file = (document: unknown) => JSON.stringify({ format: DS_CANVAS_FILE_FORMAT, ...(document as Record<string, unknown>) });

test("a domios.canvas/2 file reads revision, regions, item region/author, optional frames, default ids and named views", () => {
  const parsed = parseDsCanvasFile(file({
    title: "Options",
    revision: 4,
    regions: [
      { id: "ui", name: "UI", owner_tab_id: "tab_1", owner_label: "Milo", x: 0, y: 0, w: 960, h: 640, color: "#38bdf8" },
    ],
    items: [
      { kind: "image", src: "/work/a.png", x: 0, y: 0, w: 640, h: 400, region: "ui", author: { tab_id: "tab_1", label: "Milo" } },
      { id: "mock", kind: "html", html: "<b>B</b>", title: "Mock" },
      { kind: "note", markdown: "**A** wins", author: { label: "Owner" } },
    ],
    views: [{ name: "compare", x: 0, y: 0, w: 1160, h: 400 }],
  }));
  assert.ok(parsed.ok);
  assert.equal(parsed.canvas.title, "Options");
  assert.equal(parsed.canvas.revision, 4);
  assert.deepEqual(parsed.canvas.regions, [
    { id: "ui", name: "UI", owner_tab_id: "tab_1", owner_label: "Milo", x: 0, y: 0, w: 960, h: 640, color: "#38bdf8" },
  ]);
  assert.deepEqual(parsed.canvas.items.map((item) => [item.id, item.kind]), [["item-1", "image"], ["mock", "html"], ["item-3", "note"]]);
  assert.deepEqual(parsed.canvas.items[0], {
    id: "item-1",
    kind: "image",
    src: "/work/a.png",
    x: 0,
    y: 0,
    w: 640,
    h: 400,
    region: "ui",
    author: { tab_id: "tab_1", label: "Milo" },
  });
  assert.deepEqual(parsed.canvas.views, [{ name: "compare", x: 0, y: 0, w: 1160, h: 400 }]);

  // Empty items array is valid for a freshly created v2 board.
  const empty = parseDsCanvasFile(file({ title: "Empty", revision: 0, regions: [], items: [] }));
  assert.ok(empty.ok);
  assert.equal(empty.canvas.items.length, 0);
});

test("legacy domios.canvas/1, unknown versions, missing format headers, and malformed JSON are refused calmly", () => {
  assert.equal(DS_CANVAS_FILE_FORMAT, "domios.canvas/2");
  assert.equal(DS_CANVAS_OLD_FORMAT_MESSAGE, "This board uses an old format and cannot be shown.");
  const items = `"items":[{"kind":"note","markdown":"hi"}]`;

  const oldFormatCases = [
    `{"format":"domios.canvas/1",${items}}`,
    `{"format":"domios.canvas/1.4",${items}}`,
    `{"format":"domios.canvas/99",${items}}`,
    `{"format":"domios.canvas/2.",${items}}`,
    `{${items}}`,
    `{${items},"format":"domios.canvas/2"}`,
    `{"format":2,${items}}`,
  ];
  for (const text of oldFormatCases) {
    const parsed = parseDsCanvasFile(text);
    assert.equal(parsed.ok, false, text);
    if (!parsed.ok) assert.equal(parsed.kind, "old_format", text);
  }

  const malformedCases = [
    `{"format":"domios.canvas/2","items":[}`,
    `{"format":"domios.canvas/2","items":[{"kind":"note","markdown":"\\ud800"}]}`,
    `not json at all`,
    ``,
  ];
  for (const text of malformedCases) {
    const parsed = parseDsCanvasFile(text);
    assert.equal(parsed.ok, false, text);
    if (!parsed.ok) assert.equal(parsed.kind, "malformed", text);
  }
});

test("an invalid domios.canvas/2 description explains itself in one sentence", () => {
  const cases: [string, RegExp][] = [
    [file({ items: Array.from({ length: 65 }, (_, i) => ({ id: `n${i}`, kind: "note", markdown: "x" })) }), /at most 64 items/],
    [file({ items: [{ kind: "image" }] }), /Item 1 \(image\) needs "src" text/],
    [file({ items: [{ kind: "html", html: "x", src: "/a" }] }), /Item 1 has an unknown field "src"/],
    [file({ items: [{ kind: "note", markdown: "x", x: "1" }] }), /Item 1 has an invalid x/],
    [file({ items: [{ kind: "note", markdown: "x", h: -4 }] }), /Item 1 has an invalid h/],
    [file({ items: [{ kind: "note", markdown: "x", author: { label: "" } }] }), /author needs a label/],
    [file({ items: [{ kind: "note", markdown: "x" }], views: [{ name: "a", x: 0, y: 0, w: 1 }] }), /View 1 needs x, y and positive w and h/],
    [file({ items: [{ kind: "note", markdown: "x" }], regions: [{ id: "bad id", name: "x", x: 0, y: 0, w: 10, h: 10 }] }), /Region 1 has an id/],
    [file({ items: [{ kind: "note", markdown: "x" }], layout: "grid" }), /Invalid layout/],
  ];
  for (const [text, reason] of cases) {
    const parsed = parseDsCanvasFile(text);
    assert.equal(parsed.ok, false, text);
    if (!parsed.ok) {
      assert.equal(parsed.kind, "invalid", text);
      assert.match(parsed.reason, reason, text);
    }
  }
});

test("canvas files keep the ds-html byte bound, 32-region bound, and 32-file item bound", () => {
  const oversized = parseDsCanvasFile(file({ items: [{ kind: "html", html: "x".repeat(200_000) }] }));
  assert.equal(oversized.ok, false);
  const files = (count: number) => file({ items: Array.from({ length: count }, (_, index) => ({ kind: "image", src: `/work/${index}.png` })) });
  assert.equal(parseDsCanvasFile(files(32)).ok, true);
  assert.equal(parseDsCanvasFile(files(33)).ok, false);
  const regions = (count: number) => file({
    regions: Array.from({ length: count }, (_, i) => ({ id: `r${i}`, name: `R${i}`, x: i * 100, y: 0, w: 80, h: 80 })),
    items: [],
  });
  assert.equal(parseDsCanvasFile(regions(32)).ok, true);
  assert.equal(parseDsCanvasFile(regions(33)).ok, false);
});

test("a canvas file accepts domios.canvas/2 minor versions and validates file paths", () => {
  const items = `"items":[{"kind":"image","src":"/work/a.png"}]`;
  assert.ok(parseDsCanvasFile(`\n{ "format": "${DS_CANVAS_FILE_FORMAT}", ${items} }`).ok);
  assert.ok(parseDsCanvasFile(`{"format":"domios.canvas/2.1",${items}}`).ok);
  for (const path of ["/work/board.canvas.json", "C:\\work\\Board.Canvas.JSON"]) assert.ok(isDsCanvasFilePath(path), path);
  for (const path of ["/work/board.canvas", "/work/board.json", "/work/.canvas.json", "/work/board.dscanvas"]) assert.ok(!isDsCanvasFilePath(path), path);
});

test("canvas files accept rich media item kinds and reject invalid media paths", () => {
  const parsed = parseDsCanvasFile(file({
    title: "Media Board",
    items: [
      { id: "a1", kind: "audio", src: "/media/a.mp3", label: "Audio A", meta: "0:12", pick: "A" },
      { id: "v1", kind: "video", src: "/media/v.mp4", poster: "/media/v.jpg", label: "Clip" },
      { id: "m1", kind: "model3d", src: "/media/hero.glb", poster: "/media/hero.png", clip: "Walk" },
      { id: "c1", kind: "compare", before: "/media/before.png", after: "/media/after.png", label: "Diff" },
    ],
  }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.canvas.items.map((item) => item.kind), ["audio", "video", "model3d", "compare"]);
  assert.equal(parseDsCanvasFile(file({ items: [{ kind: "compare", before: "/a.png", after: "rel.png" }] })).ok, false);
  assert.equal(parseDsCanvasFile(file({ items: [{ kind: "model3d", src: "/a.glb", poster: "rel.png" }] })).ok, false);
});

test("reconcileDsCanvas keeps unchanged item objects and nextDsCanvasNoteId picks the next unused note id", () => {
  const first = parseDsCanvasFile(file({
    revision: 1,
    regions: [{ id: "r1", name: "Area", x: 0, y: 0, w: 400, h: 300 }],
    items: [
      { id: "shot", kind: "image", src: "/a.png" },
      { id: "note-1", kind: "note", markdown: "before" },
    ],
  }));
  const second = parseDsCanvasFile(file({
    revision: 2,
    regions: [{ id: "r1", name: "Area", x: 0, y: 0, w: 400, h: 300 }],
    items: [
      { id: "shot", kind: "image", src: "/a.png" },
      { id: "note-1", kind: "note", markdown: "after" },
    ],
  }));
  assert.ok(first.ok && second.ok);
  assert.equal(reconcileDsCanvas(first.canvas, first.canvas), first.canvas);
  const merged = reconcileDsCanvas(first.canvas, second.canvas);
  assert.equal(merged.items[0], first.canvas.items[0], "unchanged items keep reference identity");
  assert.notEqual(merged.items[1], first.canvas.items[1], "changed items receive the new reference");
  assert.equal(merged.regions, first.canvas.regions, "unchanged regions keep reference identity");
  assert.equal(nextDsCanvasNoteId(first.canvas), "note-2");
});

test("canvas baseline validates text geometry and survives parsing", () => {
  const item = { id: "n", kind: "note", markdown: "text", h: 100, baseline: 25.5 };
  const parsed = parseDsCanvasFile(file({ items: [item] }));
  assert.ok(parsed.ok);
  assert.equal(parsed.canvas.items[0].baseline, 25.5);
  for (const baseline of [-1, 101, 0.0001]) {
    assert.equal(parseDsCanvasFile(file({ items: [{ ...item, baseline }] })).ok, false);
  }
  assert.equal(parseDsCanvasFile(file({ items: [{ id: "i", kind: "image", src: "/a.png", h: 100, baseline: 10 }] })).ok, false);
});

test("canvas preserves validated saved layouts at board and region scope", () => {
  const layout = { sources: [{ label: "file.vfl", line: 2, text: "H:|-[a]" }], default_gap: 24, distribute_equal: false, overridden: true };
  const region = { id: "r", name: "Region", x: 0, y: 0, w: 200, h: 200, layout };
  const parsed = parseDsCanvasFile(file({ layout, regions: [region], items: [] }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.canvas.layout, layout);
  assert.deepEqual(parsed.canvas.regions[0].layout, layout);
  assert.equal(parseDsCanvasFile(file({ layout: { ...layout, default_gap: 0.0001 }, items: [] })).ok, false);
  assert.equal(parseDsCanvasFile(file({ regions: [{ ...region, layout: { ...layout, sources: [] } }], items: [] })).ok, false);
});

test("text baselines use the rendered default height when height is omitted", () => {
  const note = { id: "n", kind: "note", markdown: "n", baseline: 180 };
  const html = { id: "h", kind: "html", html: "text", baseline: 360 };
  const parsed = parseDsCanvasFile(file({ items: [note, html] }));
  assert.ok(parsed.ok);
  assert.equal(parsed.canvas.items[0].h, undefined);
  assert.equal(parsed.canvas.items[0].baseline, 180);
  assert.equal(parseDsCanvasFile(file({ items: [{ ...note, baseline: 181 }] })).ok, false);
  assert.equal(parseDsCanvasFile(file({ items: [{ ...html, baseline: 361 }] })).ok, false);
});
