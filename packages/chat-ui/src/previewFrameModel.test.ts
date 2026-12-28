import assert from "node:assert/strict";
import test from "node:test";
import { DOCUMENT_PREVIEW_CAP, PHONE_DOCUMENT_PREVIEW_CAP, HTML_PREVIEW_CAP,
  PreviewFrameMemory, previewFrameHeight, previewOverflows } from "./previewFrameModel";

test("known complete previews clamp their whole card while unknown documents and HTML keep their caps", () => {
  assert.equal(DOCUMENT_PREVIEW_CAP, 176);
  assert.equal(PHONE_DOCUMENT_PREVIEW_CAP, 160);
  assert.equal(HTML_PREVIEW_CAP, 320);
  for (const cap of [DOCUMENT_PREVIEW_CAP, PHONE_DOCUMENT_PREVIEW_CAP, HTML_PREVIEW_CAP]) {
    assert.equal(previewFrameHeight(cap), cap);
    assert.equal(previewFrameHeight(cap, Number.NaN), cap);
    assert.equal(previewFrameHeight(cap, 40), 80);
    assert.equal(previewFrameHeight(cap, 94.1), 95);
    assert.equal(previewFrameHeight(cap, 1000), cap);
  }
});

test("an unknown first preview never shrinks after ready/error or a same-layout remount", () => {
  const frames = new PreviewFrameMemory();
  const key = "row-A/source/wide/font-A";
  assert.equal(frames.reserve(key, 176), 176);
  assert.equal(frames.reserve(key, 176, 40), 176);
  assert.equal(frames.reserve(key, 176), 176);
  assert.equal(frames.reserve("row-B/source/wide/font-A", 176, 40), 80);
  assert.equal(frames.reserve("row-A/source/phone/font-A", 160), 160);
  assert.equal(frames.reserve("row-A/source/wide/font-B", 176, 96), 96);
});

test("HTML measurements help a future first paint without resizing an already reserved row", () => {
  const sizes = new PreviewFrameMemory(), frames = new PreviewFrameMemory();
  assert.equal(frames.reserve("row-A", 320, sizes.read("same-html/width/font")), 320);
  sizes.remember("same-html/width/font", 62);
  assert.equal(frames.reserve("row-A", 320, sizes.read("same-html/width/font")), 320);
  assert.equal(frames.reserve("row-B", 320, sizes.read("same-html/width/font")), 80);
  assert.equal(frames.reserve("row-C", 320, sizes.read("other-html/width/font")), 320);
});

test("the inner bottom fade exists only while actual content remains below the viewport", () => {
  assert.equal(previewOverflows(50, 100), false);
  assert.equal(previewOverflows(101, 100), false);
  assert.equal(previewOverflows(140, 100), true);
  assert.equal(previewOverflows(140, 100, 40), false);
  assert.equal(previewOverflows(140, 0), false);
});
