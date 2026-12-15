import assert from "node:assert/strict";
import test from "node:test";
import { extractTransferFiles, identifyOpaqueImage, imageUploadName, isFileTransfer, planFileDrop, unreadablePaste } from "./composerTransferModel";

test("iOS items-only JPEG drop extracts one file despite an empty files list", () => {
  const photo = new File(["pixels"], "photo", { type: "image/jpeg" });
  const data = { files: [], types: ["public.jpeg"], items: [{ kind: "file", type: "image/jpeg", getAsFile: () => photo }] };
  assert.equal(isFileTransfer(data), true);
  assert.deepEqual(extractTransferFiles(data), [photo]);
  assert.equal(imageUploadName(photo.name, photo.type), "photo.jpg");
});

test("desktop files and items representations produce one chip input", () => {
  const photo = new File(["pixels"], "photo.png", { type: "image/png", lastModified: 1 });
  const duplicate = new File(["pixels"], "photo.png", { type: "image/png", lastModified: 1 });
  assert.deepEqual(extractTransferFiles({ files: [photo], items: [{ kind: "file", type: photo.type, getAsFile: () => duplicate }] }), [photo]);
});

test("clipboard paste whose items mint a fresh File per read yields one file", () => {
  const listed = new File(["pixels"], "image.png", { type: "image/png", lastModified: 1 });
  const minted = () => new File(["pixels"], "image.png", { type: "image/png", lastModified: Date.now() + 1000 });
  assert.deepEqual(extractTransferFiles({ files: [listed], items: [{ kind: "file", type: "image/png", getAsFile: minted }] }), [listed]);
});

test("HEIC and unreadable photo drags are recognized for cancellation and visible refusal", () => {
  for (const type of ["image/heic", "public.heic", "public.jpeg"]) {
    const data = { files: [], items: [{ kind: "file", type, getAsFile: () => null }], types: [type] };
    assert.equal(isFileTransfer(data), true);
    assert.deepEqual(extractTransferFiles(data), []);
    assert.equal(planFileDrop(data).preventNavigation, true);
    assert(planFileDrop(data).error);
  }
  assert.equal(imageUploadName("photo.heic", "image/heic"), "photo.heic");
  assert.equal(imageUploadName("photo.heic", ""), "photo.heic");
});

test("an image type on the drop item names an opaque Safari file only once", () => {
  const bytes = new File(["pixels"], "image.bin");
  const item = { kind: "file", type: "public.heic", getAsFile: () => bytes };
  const result = planFileDrop({ files: [bytes], items: [item], types: ["Files"] });
  assert.deepEqual(result.files.map(file => file.name), ["image.heic"]);
  assert.equal(result.files[0].size, bytes.size);
  assert.equal(result.error, null);
  const unreadable = planFileDrop({ types: ["public.jpeg"], items: [
    { ...item, getAsFile: () => { throw new Error("external data withdrawn"); } },
  ] });
  assert.equal(unreadable.files.length, 0);
  assert.ok(unreadable.error);
});

test("a generic image UTI accepts known file bytes and refuses unreadable images", async () => {
  const data = { types: ["public.image"], files: [new File([new Uint8Array([0xff, 0xd8, 0xff])], "photo")] };
  const drop = planFileDrop(data);
  assert(drop.needsImageType);
  assert.equal((await identifyOpaqueImage(drop.files[0]))?.name, "photo.jpg");
  assert.equal(await identifyOpaqueImage(new File(["unreadable"], "photo")), null);
});

test("image URL drops refuse visibly without navigating; all composer drops cancel navigation", () => {
  assert(planFileDrop({ types: ["text/uri-list"] }).error);
  assert.equal(planFileDrop({ types: ["text/uri-list"] }).preventNavigation, true);
  assert.equal(planFileDrop({ types: [] }).preventNavigation, true);
});

test("mixed text and image keeps the file; plain text is not intercepted", () => {
  const photo = new File(["pixels"], "photo.jpg", { type: "image/jpeg" });
  assert.deepEqual(extractTransferFiles({ files: [photo], types: ["text/plain", "Files"] }), [photo]);
  assert.equal(isFileTransfer({ types: ["text/plain"] }), false);
});

const heic = (file: File | null) => ({ kind: "file", type: "public.heic", getAsFile: () => file });

test("an iOS heic item with no readable file is refused visibly, alone or beside a readable one", () => {
  assert(planFileDrop({ files: [], types: ["public.heic"], items: [heic(null)] }).error);
  const partial = planFileDrop({ files: [], types: ["Files"], items: [heic(new File(["pixels"], "a.heic")), heic(null)] });
  assert.equal(partial.files.length, 1);
  assert(partial.error);
  const emptyPromise = planFileDrop({ types: ["Files"], files: [new File(["pixels"], "a.heic"), new File([], "b.heic")] });
  assert(emptyPromise.error);
});

test("an iPhone photo with an empty MIME type keeps its name and is not refused", () => {
  const drop = planFileDrop({ types: ["Files"], files: [new File(["pixels"], "IMG_1.HEIC")] });
  assert.deepEqual(drop.files.map(file => file.name), ["IMG_1.HEIC"]);
  assert.equal(drop.error, null);
});

test("a paste offering an unreadable file is refused; a text paste is not", () => {
  assert(unreadablePaste({ items: [heic(null)], types: ["Files"] }));
  assert.equal(unreadablePaste({ items: [{ kind: "string", type: "text/plain", getAsFile: () => null }] }), null);
});

test("empty stub in files falls back to readable items, TIFF/HEIF brands identify, and unreadable drop names +", async () => {
  const emptyStub = new File([], "IMG_1.HEIC", { type: "image/heic" });
  const realPhoto = new File(["real-bytes"], "IMG_1.HEIC", { type: "image/heic" });
  const recovered = planFileDrop({
    files: [emptyStub],
    items: [{ kind: "file", type: "image/heic", getAsFile: () => realPhoto }],
    types: ["Files"],
  });
  assert.equal(recovered.error, null);
  assert.deepEqual(recovered.files.map((f) => [f.name, f.size]), [["IMG_1.HEIC", realPhoto.size]]);

  const tiff = new File([new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00])], "photo");
  assert.equal((await identifyOpaqueImage(tiff))?.name, "photo.tiff");
  const heif = new File([new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x61, 0x66])], "shot");
  assert.equal((await identifyOpaqueImage(heif))?.name, "shot.heif");

  const emptyDrop = planFileDrop({ files: [], items: [heic(null)], types: ["public.heic"] });
  assert.match(emptyDrop.error ?? "", /\+/);
});
