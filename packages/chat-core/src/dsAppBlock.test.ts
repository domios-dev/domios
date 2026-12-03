import assert from "node:assert/strict";
import test from "node:test";
import {
  DsBlockScanner,
  formatEmbedActionMessage,
  parseDsBlocks,
  parseEmbedActionMessage,
  parseEmbedActionSegments,
  serializeDsBlock,
} from "./index";

test("<ds-app> parses and round-trips valid params, title, and height", () => {
  const src = '<ds-app app="video-studio" view="shots" params=\'{"project":"teaser","ids":["S01","S03"]}\' title="Teaser shots" height="280" />';
  const segments = parseDsBlocks(src);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, "block");
  if (segments[0].type !== "block" || segments[0].block.kind !== "app") throw new Error("expected app block");
  assert.deepEqual(segments[0].block, {
    kind: "app",
    app: "video-studio",
    view: "shots",
    params: { project: "teaser", ids: ["S01", "S03"] },
    title: "Teaser shots",
    height: 280,
  });
  const serialized = serializeDsBlock(segments[0].block);
  const reparsed = parseDsBlocks(serialized);
  assert.equal(reparsed.length, 1);
  assert.deepEqual(reparsed[0].type === "block" && reparsed[0].block, segments[0].block);
});

test("<ds-app> defaults missing params to empty object", () => {
  const segments = parseDsBlocks('<ds-app app="canvas" view="board" />');
  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, "block");
  if (segments[0].type !== "block" || segments[0].block.kind !== "app") throw new Error("expected app block");
  assert.deepEqual(segments[0].block, {
    kind: "app",
    app: "canvas",
    view: "board",
    params: {},
  });
});

test("<ds-app> rejects malformed slugs, reserved Windows names, invalid JSON, oversized params, and deep nesting", () => {
  const cases = [
    '<ds-app app="BAD_SLUG" view="shots" />',
    '<ds-app app="nul" view="shots" />',
    '<ds-app app="canvas" view="../escape" />',
    '<ds-app app="canvas" view="board" params="[1,2,3]" />',
    '<ds-app app="canvas" view="board" params="{bad json" />',
    '<ds-app app="canvas" view="board" height="20" />',
    '<ds-app app="canvas" view="board" height="900" />',
    `<ds-app app="canvas" view="board" params='{"big":"${"x".repeat(4200)}"}' />`,
    '<ds-app app="canvas" view="board" params=\'{"a":{"b":{"c":{"d":{"e":{"f":{"g":1}}}}}}}\' />',
    '<ds-app app="canvas" view="board" unknown="1" />',
  ];
  for (const sample of cases) {
    const segments = parseDsBlocks(sample);
    assert.equal(segments[0]?.type, "malformed", `expected malformed for ${sample}`);
  }
});

test("<ds-app> stays inert inside code fences, blockquotes, lists, and untrusted envelopes", () => {
  const fenced = '```xml\n<ds-app app="canvas" view="board" />\n```';
  assert.equal(parseDsBlocks(fenced).some((seg) => seg.type === "block"), false);

  const quoted = '> <ds-app app="canvas" view="board" />';
  assert.equal(parseDsBlocks(quoted).some((seg) => seg.type === "block"), false);

  const untrusted = parseDsBlocks('<ds-app app="canvas" view="board" />', { id: "u", trusted: false });
  assert.equal(untrusted[0]?.type, "inert");
});

test("<ds-app> preserves committed segment identity and parses params JSON once across streaming chunks", () => {
  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return originalParse(...args);
  }) as typeof JSON.parse;

  try {
    const scanner = new DsBlockScanner({ id: "msg-stream", trusted: true });
    scanner.append("Intro line.\n");
    scanner.append('<ds-app app="canvas" ');
    scanner.append('view="board" params=\'{"boardId":"b1",');
    // Incomplete tag must not invoke JSON.parse yet.
    assert.equal(parseCalls, 0);

    const committed = scanner.append('"view":"overview"}\' />\n');
    const blockSeg = committed.find((seg) => seg.type === "block");
    assert.ok(blockSeg);
    assert.equal(parseCalls, 1);

    // 20 subsequent streaming chunks must preserve exact segment object identity and never re-parse.
    for (let i = 0; i < 20; i += 1) {
      const next = scanner.append(`Streaming token chunk ${i}\n`);
      assert.equal(next.find((seg) => seg.type === "block"), blockSeg);
    }
    const afterFinish = scanner.finish("ended");
    assert.equal(afterFinish.find((seg) => seg.type === "block"), blockSeg);
    assert.equal(parseCalls, 1);
  } finally {
    JSON.parse = originalParse;
  }
});

test("embed action message format & parse keeps clean human label and structured metadata", () => {
  const formatted = formatEmbedActionMessage({
    app: "video-studio",
    appTitle: "Video Studio",
    view: "shots",
    action: "approve",
    payload: { label: "Approve S03", project: "teaser", shotId: "S03" },
  });
  assert.ok(formatted);
  assert.ok(formatted.startsWith("Approve S03\n\n[domios:embed-action"));

  const parsed = parseEmbedActionMessage(formatted);
  assert.deepEqual(parsed, {
    visibleText: "Approve S03",
    meta: {
      app: "video-studio",
      view: "shots",
      action: "approve",
      payload: { project: "teaser", shotId: "S03" },
      payloadJson: '{"project":"teaser","shotId":"S03"}',
    },
  });

  const fallbackFormatted = formatEmbedActionMessage({
    app: "metrics-widget",
    appTitle: "Metrics",
    view: "sparkline",
    action: "zoom",
    payload: { window: "24h" },
  });
  const fallbackParsed = parseEmbedActionMessage(fallbackFormatted!);
  assert.equal(fallbackParsed?.visibleText, "Metrics · sparkline: zoom");
  assert.deepEqual(fallbackParsed?.meta.payload, { window: "24h" });
  assert.equal(parseEmbedActionMessage("Just a normal owner chat message"), null);

  // Segmented messages (as returned by committed Claude threads) strip the footer cleanly.
  const singleSeg = parseEmbedActionSegments([{ type: "text", text: formatted }]);
  assert.deepEqual(singleSeg, {
    segments: [{ type: "text", text: "Approve S03" }],
    meta: parsed!.meta,
  });

  const splitSeg = parseEmbedActionSegments([
    { type: "text", text: "Approve S03" },
    { type: "text", text: formatted.slice("Approve S03".length) },
  ]);
  assert.deepEqual(splitSeg, {
    segments: [{ type: "text", text: "Approve S03" }],
    meta: parsed!.meta,
  });

  const pasteSeg = parseEmbedActionSegments([{ type: "paste", id: "p1", body: formatted }]);
  assert.deepEqual(pasteSeg, {
    segments: [{ type: "paste", id: "p1", body: "Approve S03" }],
    meta: parsed!.meta,
  });

  assert.equal(parseEmbedActionSegments([{ type: "text", text: "Just a normal owner chat message" }]), null);
});
