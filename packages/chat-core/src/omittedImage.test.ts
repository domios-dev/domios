import assert from "node:assert/strict";
import { test } from "node:test";
import { omittedImageBytes } from "./omittedImage";
import { inlineAttachmentSrc } from "./userAttachments";
import { clipMessage, messagesQuote } from "./messageClipboard";

test("host omission metadata never becomes an attachment source or quoted picture", () => {
  const marker = "[image omitted: 20971520 bytes]";
  assert.equal(omittedImageBytes(marker), 20971520);
  assert.equal(omittedImageBytes(`data:image/png;base64,${marker}`), 20971520);
  for (const value of [undefined, "", "AAAA", "[image omitted: -1 bytes]", "[image omitted: 9007199254740992 bytes]", `note ${marker}`]) {
    assert.equal(omittedImageBytes(value), null);
  }
  assert.equal(omittedImageBytes("[image omitted: 0 bytes]"), 0);
  assert.equal(inlineAttachmentSrc({ id: "raw", mimeType: "image/png", data: marker, path: "/own/image.png" }), null);
  assert.equal(inlineAttachmentSrc({ id: "url", mimeType: "image/png", url: `data:image/png;base64,${marker}` }), null);
  assert.equal(inlineAttachmentSrc({ id: "real", mimeType: "image/png", data: "AAAA" }), "data:image/png;base64,AAAA");
  const clip = clipMessage({ id: "omitted", type: "image", content: "", imageData: marker, imageMimeType: "image/png" }, undefined,
    { agent: "Fixture", formatTime: () => undefined });
  assert.match(clip.source, /20\.0 MB/);
  assert.equal(messagesQuote([clip]).includes(marker), false);
  assert.equal(messagesQuote([clip]).includes("data:image"), false);
});
