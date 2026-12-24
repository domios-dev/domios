import assert from "node:assert/strict";
import { test } from "vitest";
import { nativeDropPositionToClient } from "../../lib/nativeBridge";
import {
  buildDomiosDragMessage,
  buildDomiosFilesMessage,
  dragMetaFromPaths,
  extractDragKinds,
  hitTestAppDropTarget,
  type AppDropCandidate,
} from "./workspaceAppFileDropModel";

test("routes drops inside docked or full app frame to the app with frame-relative coords, leaving terminal outside", () => {
  const candidates: AppDropCandidate[] = [
    {
      appId: "video-studio",
      mode: "docked",
      zIndex: 26,
      visible: true,
      rect: { left: 700, top: 40, right: 1200, bottom: 760 },
    },
  ];

  // Drop on left terminal pane -> null (terminal handles it as before).
  assert.equal(hitTestAppDropTarget({ x: 350, y: 200 }, candidates), null);

  // Drop inside docked app frame -> routed to video-studio with frame-relative coords.
  assert.deepEqual(hitTestAppDropTarget({ x: 825, y: 190 }, candidates), {
    appId: "video-studio",
    x: 125,
    y: 150,
  });
});

test("prefers highest z-index floating app over docked/full apps and ignores hidden or occluded frames", () => {
  const candidates: AppDropCandidate[] = [
    {
      appId: "full-app",
      mode: "full",
      zIndex: 26,
      visible: true,
      rect: { left: 0, top: 0, right: 1000, bottom: 800 },
    },
    {
      appId: "float-low",
      mode: "floating",
      zIndex: 45,
      visible: true,
      rect: { left: 100, top: 100, right: 500, bottom: 500 },
    },
    {
      appId: "float-high",
      mode: "floating",
      zIndex: 60,
      visible: true,
      rect: { left: 200, top: 200, right: 600, bottom: 600 },
    },
    {
      appId: "float-hidden",
      mode: "floating",
      zIndex: 99,
      visible: false,
      rect: { left: 200, top: 200, right: 600, bottom: 600 },
    },
    {
      appId: "float-occluded",
      mode: "floating",
      zIndex: 100,
      visible: true,
      occluded: true,
      rect: { left: 200, top: 200, right: 600, bottom: 600 },
    },
  ];

  assert.deepEqual(hitTestAppDropTarget({ x: 300, y: 350 }, candidates), {
    appId: "float-high",
    x: 100,
    y: 150,
  });

  assert.deepEqual(hitTestAppDropTarget({ x: 150, y: 150 }, candidates), {
    appId: "float-low",
    x: 50,
    y: 50,
  });

  assert.deepEqual(hitTestAppDropTarget({ x: 800, y: 700 }, candidates), {
    appId: "full-app",
    x: 800,
    y: 700,
  });
});

const detachedFrame: AppDropCandidate = {
  appId: "art-refs",
  mode: "detached",
  zIndex: 1,
  visible: true,
  rect: { left: 0, top: 40, right: 800, bottom: 640 },
};

test.each([
  { windowPoint: { x: 202, y: 282 }, framePoint: { x: 202, y: 242 } },
  { windowPoint: { x: 232, y: 323 }, framePoint: { x: 232, y: 283 } },
])(
  "hits the same detached frame point at DPR 2 with logical or physical input ($framePoint)",
  ({ windowPoint, framePoint }) => {
    const logicalPoint = nativeDropPositionToClient(windowPoint, false, 2);
    const physicalPoint = nativeDropPositionToClient({ x: windowPoint.x * 2, y: windowPoint.y * 2 }, true, 2);
    const expectedHit = { appId: detachedFrame.appId, ...framePoint };
    assert.deepEqual(hitTestAppDropTarget(logicalPoint, [detachedFrame]), expectedHit);
    assert.deepEqual(hitTestAppDropTarget(physicalPoint, [detachedFrame]), expectedHit);
  },
);

test("puts the release point in both successful and rejected inbox receipts", () => {
  const hover = hitTestAppDropTarget(nativeDropPositionToClient({ x: 202, y: 282 }, false, 2), [detachedFrame]);
  const release = hitTestAppDropTarget(nativeDropPositionToClient({ x: 232, y: 323 }, false, 2), [detachedFrame]);
  assert.ok(hover && release);
  const drag = buildDomiosDragMessage("over", dragMetaFromPaths(["/tmp/picture.png"]), hover);
  assert.deepEqual([drag.x, drag.y], [202, 242]);

  const file = { path: ".domios-inbox/picture.png", name: "picture.png", size: 10, mime: "image/png" };
  const receipt = buildDomiosFilesMessage({ ok: true, drop_id: "release", files: [file] }, release);
  assert.deepEqual(receipt, {
    protocol: "domios.app/1",
    type: "domios:files",
    ok: true,
    source: "host-inbox",
    x: 232,
    y: 283,
    dropId: "release",
    files: [file],
  });
  const rejection = buildDomiosFilesMessage({
    ok: false,
    error: "directory_not_allowed",
    message: "Directories cannot be dropped",
  }, release);
  assert.deepEqual([rejection.x, rejection.y], [232, 283]);
});

test("extracts deduplicated lowercase extensions only without leaking paths or basenames", () => {
  const paths = [
    "C:\\Users\\Example\\Videos\\secret-project\\Clip 01.MP4",
    "/Users/example/Pictures/poster.PNG",
    "/tmp/another.mp4",
    "/tmp/README",
    "/tmp/.hidden",
  ];
  const kinds = extractDragKinds(paths);
  assert.deepEqual(kinds, ["mp4", "png"]);

  const meta = dragMetaFromPaths(paths);
  assert.equal(meta.count, 5);
  assert.deepEqual(meta.kinds, ["mp4", "png"]);

  const enterMsg = buildDomiosDragMessage("enter", meta, { x: 42, y: 84 });
  assert.deepEqual(enterMsg, {
    protocol: "domios.app/1",
    type: "domios:drag",
    phase: "enter",
    x: 42,
    y: 84,
    count: 5,
    kinds: ["mp4", "png"],
  });
  const serialized = JSON.stringify(enterMsg);
  assert.equal(serialized.includes("secret-project"), false);
  assert.equal(serialized.includes("Example"), false);
  assert.equal(serialized.includes("Clip 01"), false);

  const leaveMsg = buildDomiosDragMessage("leave", meta);
  assert.deepEqual(leaveMsg, {
    protocol: "domios.app/1",
    type: "domios:drag",
    phase: "leave",
    count: 0,
    kinds: [],
  });
});
