import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_AREA_QUESTION_CONTEXT,
  buildAppAreaQuestionCardModel,
  composeAppAreaQuestionFrame,
  filterAppAreaState,
  formatAppStateRows,
  isHiddenAppStateKey,
  parseAppAreaQuestionFrame,
  type AppChatOrigin,
  type ComposeAppAreaQuestionInput,
} from "./appAreaQuestion";
import type { MessageSegment } from "./envelope";

const SAMPLE_INPUT: ComposeAppAreaQuestionInput = {
  appId: "app_ba80dfe3",
  slug: "video-studio",
  title: "Video Studio",
  icon: "film",
  question: "Please confirm what you received — region, elements, and this question.\nSecond line preserved.",
  region: {
    x: 268,
    y: 716,
    width: 398,
    height: 36,
    frameWidth: 1415,
    frameHeight: 1000,
    xPct: 18.9,
    yPct: 71.6,
    wPct: 28.1,
    hPct: 3.6,
  },
  elements: [
    { role: "button", name: "S02 · Clay Pass Base (3.0s)", agentId: "clip:clip_s02" },
    { role: "group", name: null, agentId: "timeline-stage" },
    { role: "img", name: "S01 key", agentId: null },
  ],
  elementsTruncated: 4,
  state: {
    view: "timeline",
    aspectRatio: "16:9",
    durationSec: 18,
    playheadSec: 0,
    playing: false,
    projectSlug: "domios-demo",
    sceneCount: 0,
    selectedClipIds: ["clip_s02", "clip_s03"],
    trackCount: 4,
    activeExportJobId: null,
    theme: "dark",
    themeMode: "dark",
    colorScheme: "dark",
    appearance: "deep-ocean",
    schema: "video-studio.state/1",
    $schema: "video-studio.state/1",
    protocol: "domios.app/1",
    host: "desktop",
    appId: "app_ba80dfe3",
    controllerTabId: "tab-orch",
    openHandles: ["open"],
    isRemoteMesh: false,
    windowMode: "docked",
  },
  screenshotPath: "/tmp/domios/images/video-crop.png",
};

test("compose and parse app area-question envelope round trip with full agent fidelity", () => {
  const wire = composeAppAreaQuestionFrame(SAMPLE_INPUT);

  assert.ok(
    wire.startsWith(
      '<domios from="app" context="area-question" app="video-studio" app_id="app_ba80dfe3" title="Video Studio" icon="film">',
    ),
    `unexpected opening tag: ${wire.slice(0, 140)}`,
  );
  assert.ok(wire.endsWith("</domios>"));
  assert.ok(wire.includes('<domios type="attachment" kind="image" path="/tmp/domios/images/video-crop.png" />'));
  assert.ok(!wire.includes("## App area question"), "legacy markdown heading must not appear");
  assert.ok(!wire.includes("**View/State:**"), "legacy bold markdown must not appear");
  assert.ok(!wire.includes('"theme"'), "theme key must be stripped at compose time");
  assert.ok(!wire.includes('"schema"'), "host schema key must be stripped at compose time");

  const reparsed = parseAppAreaQuestionFrame(wire);
  assert.ok(reparsed, "composed frame must parse cleanly");
  assert.deepEqual(reparsed.origin, {
    kind: "app",
    context: APP_AREA_QUESTION_CONTEXT,
    appId: "app_ba80dfe3",
    slug: "video-studio",
    title: "Video Studio",
    icon: "film",
  });
  assert.equal(reparsed.parsed.question, SAMPLE_INPUT.question);
  assert.equal(reparsed.parsed.imagePath, "/tmp/domios/images/video-crop.png");
  assert.deepEqual(reparsed.parsed.region, SAMPLE_INPUT.region);
  assert.deepEqual(reparsed.parsed.elements, SAMPLE_INPUT.elements);
  assert.equal(reparsed.parsed.elementsTruncated, 4);
  assert.deepEqual(reparsed.parsed.state, {
    view: "timeline",
    aspectRatio: "16:9",
    durationSec: 18,
    playheadSec: 0,
    playing: false,
    projectSlug: "domios-demo",
    sceneCount: 0,
    selectedClipIds: ["clip_s02", "clip_s03"],
    trackCount: 4,
  });
});

test("card model puts question first, collapses details by default, drops theme/host keys, and never exposes raw JSON", () => {
  const wire = composeAppAreaQuestionFrame(SAMPLE_INPUT);
  const parsed = parseAppAreaQuestionFrame(wire)!;
  const origin: AppChatOrigin = parsed.origin;
  const body = wire.slice(wire.indexOf(">") + 1, -"</domios>".length);
  const segments: MessageSegment[] = [
    { type: "text", text: `${SAMPLE_INPUT.question}\n\n` },
    {
      type: "attachment",
      kind: "image",
      path: "/tmp/domios/images/video-crop.png",
      label: null,
      body: null,
      status: null,
    },
    { type: "text", text: "\n\n<app-area-context>\n...</app-area-context>" },
  ];

  const model = buildAppAreaQuestionCardModel(origin, body, { segments });

  assert.equal(model.appTitle, "Video Studio");
  assert.equal(model.appIcon, "film");
  assert.equal(model.badge, "Area question");
  assert.equal(model.question, SAMPLE_INPUT.question);
  assert.equal(model.detailsCollapsedByDefault, true);
  assert.equal(model.hasDetails, true);
  assert.equal(model.image?.path, "/tmp/domios/images/video-crop.png");
  assert.equal(
    model.regionSummary,
    "398×36 at (268, 716) · 18.9%, 71.6%, 28.1%×3.6% of 1415×1000",
  );
  assert.deepEqual(model.elements, SAMPLE_INPUT.elements);
  assert.equal(model.elementsTruncated, 4);

  const rowKeys = model.stateRows.map((row) => row.key);
  for (const hidden of [
    "theme",
    "themeMode",
    "colorScheme",
    "appearance",
    "schema",
    "$schema",
    "protocol",
    "host",
    "appId",
    "controllerTabId",
    "openHandles",
    "isRemoteMesh",
    "windowMode",
  ]) {
    assert.ok(!rowKeys.includes(hidden), `hidden key ${hidden} must not appear in stateRows`);
    assert.equal(isHiddenAppStateKey(hidden), true);
  }
  assert.ok(rowKeys.includes("view"));
  assert.ok(rowKeys.includes("aspectRatio"));
  assert.ok(rowKeys.includes("trackCount"));

  for (const row of model.stateRows) {
    assert.ok(!row.value.includes("{"), `state row ${row.key} leaked JSON brace: ${row.value}`);
    assert.ok(!row.value.includes("["), `state row ${row.key} leaked JSON bracket: ${row.value}`);
  }
  assert.equal(
    model.stateRows.find((row) => row.key === "selectedClipIds")?.value,
    "clip_s02, clip_s03",
  );
});

test("card model drops theme/host keys even if state arrived unfiltered and formats nested objects without raw JSON", () => {
  const rows = formatAppStateRows({
    theme: "dark",
    color_scheme: "dark",
    schema: "custom/1",
    app_id: "app_1",
    viewport: { width: 1200, height: 800 },
    selection: { clip: "S02", range: [1, 4], theme: "dark" },
    emptyList: [],
  });
  assert.deepEqual(
    rows.map((r) => [r.key, r.label, r.value]),
    [
      ["selection", "Selection", "Clip: S02 · Range: 1, 4"],
      ["emptyList", "Empty list", "None"],
      ["viewport", "Viewport", "Width: 1200 · Height: 800"],
    ],
  );
  for (const row of rows) {
    assert.ok(!/[{}\[\]]/.test(row.value), `nested value must not expose raw JSON: ${row.value}`);
  }
  assert.equal(filterAppAreaState({ theme: "dark", schema: "v1", host: "desktop" }), null);
});

test("user questions mentioning <app-area-context> and state values containing closing tags round trip safely", () => {
  const tricky = composeAppAreaQuestionFrame({
    appId: "app_escape",
    title: "Editor",
    question: "Why does prose mentioning <app-area-context> stay intact?",
    region: {
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      frameWidth: 500,
      frameHeight: 400,
      xPct: 2,
      yPct: 5,
      wPct: 20,
      hPct: 12.5,
    },
    state: { note: "Literal </app-area-context> and </domios>" },
  });

  const reparsed = parseAppAreaQuestionFrame(tricky);
  assert.ok(reparsed);
  assert.equal(reparsed.parsed.question, "Why does prose mentioning <app-area-context> stay intact?");
  assert.deepEqual(reparsed.parsed.state, { note: "Literal </app-area-context> and </domios>" });
});
