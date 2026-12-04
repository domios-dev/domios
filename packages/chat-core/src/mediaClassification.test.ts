import assert from "node:assert/strict";
import test from "node:test";
import { attachmentPreviewKind } from "./attachmentMarker";
import { parseLocalArtifactDirective } from "./localArtifactDirective";

const cases = [
  ["a.mp4", "video"], ["a.MOV", "video"], ["a.webm", "video"],
  ["a.mp3", "audio"], ["a.wav", "audio"], ["a.m4a", "audio"],
] as const;

test("playable files become players, whichever file block or attachment names them", () => {
  for (const [name, kind] of cases) {
    assert.equal(attachmentPreviewKind({ kind: "file", path: `/p/${name}` }), kind, name);
    for (const tag of ["page", "document"]) {
      assert.equal(parseLocalArtifactDirective(`<ds-${tag} src="/p/${name}" />`)?.kind, kind, `${tag} ${name}`);
    }
  }
});

test("other files keep their block", () => {
  assert.equal(attachmentPreviewKind({ kind: "image", path: "/p/a.png" }), "image");
  assert.equal(attachmentPreviewKind({ kind: "file", path: "/p/a.pdf" }), null);
  assert.equal(parseLocalArtifactDirective('<ds-document src="/p/a.pdf" />')?.kind, "document");
  assert.equal(parseLocalArtifactDirective('<ds-page src="/p/a.html" />')?.kind, "page");
});
