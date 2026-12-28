import assert from "node:assert/strict";
import { test } from "node:test";
import { dataImageSize } from "./dataImageSize";
import { MediaReservations, renderedBox, resultImageBox, rowImageBox, servedSize, singleImageBox, stageRatio, viewedImageBox, type MediaBox } from "./mediaSizeModel";

const DESKTOP = 720;
const PHONE = 358;
const WIDE = { width: 1920, height: 1080 };
const PHONE_SHOT = { width: 1170, height: 2532 };

const laid = (box: MediaBox, column: number) => {
  const { width, height } = renderedBox(box, column);
  return [Math.round(width), Math.round(height)];
};

test("a single picture keeps the loaded picture's limits on desktop and phone", () => {
  assert.deepEqual(laid(singleImageBox(WIDE), DESKTOP), [569, 320]);
  assert.deepEqual(laid(singleImageBox(WIDE), PHONE), [358, 201]);
  assert.deepEqual(laid(singleImageBox(PHONE_SHOT), DESKTOP), [148, 320]);
  assert.deepEqual(laid(singleImageBox(PHONE_SHOT), PHONE), [148, 320]);
  assert.deepEqual(laid(singleImageBox({ width: 100, height: 80 }), DESKTOP), [150, 120]);
  assert.deepEqual(laid(singleImageBox({ width: 2000, height: 100 }), PHONE), [358, 120]);
  assert.deepEqual(laid(singleImageBox({ width: 100, height: 2000 }), PHONE), [44, 320]);
});

test("an unknown size takes exactly the box a 16:9 render will take", () => {
  for (const column of [DESKTOP, PHONE]) {
    assert.deepEqual(laid(singleImageBox(null), column), laid(singleImageBox(WIDE), column));
    assert.deepEqual(laid(rowImageBox(null), column), laid(rowImageBox(WIDE), column));
    assert.deepEqual(laid(resultImageBox(null), column), laid(resultImageBox(WIDE), column));
  }
});

test("first-paint reservations keep both axes through a late size, failure and remount", () => {
  const reservations = new MediaReservations(2);
  for (const known of [null, PHONE_SHOT]) {
    const key = known ? "portrait" : "unknown";
    const first = reservations.reserve(key, known);
    for (const late of [WIDE, PHONE_SHOT, null]) {
      const current = reservations.reserve(key, late);
      for (const column of [390 - 24, 768]) {
        assert.deepEqual(renderedBox(singleImageBox(current), column), renderedBox(singleImageBox(first), column));
        assert.deepEqual(renderedBox(viewedImageBox(current), column), renderedBox(viewedImageBox(first), column));
      }
    }
  }
  reservations.reserve("third", WIDE);
  assert.deepEqual(reservations.reserve("unknown", PHONE_SHOT), PHONE_SHOT, "old unmounted reservations have a bounded lifetime");
});

test("gallery tiles share one row height and result pictures have their own cap", () => {
  assert.deepEqual(laid(rowImageBox(WIDE), DESKTOP), [284, 160]);
  assert.deepEqual(laid(rowImageBox(PHONE_SHOT), PHONE), [74, 160]);
  assert.deepEqual(laid(rowImageBox({ width: 4000, height: 500 }), PHONE), [358, 160]);
  assert.deepEqual(laid(resultImageBox(WIDE), DESKTOP), [720, 405]);
  assert.deepEqual(laid(resultImageBox({ width: 200, height: 100 }), PHONE), [200, 100]);
});

test("viewed image stages reserve the series height before dimensions arrive", () => {
  for (const column of [DESKTOP, PHONE]) {
    for (const size of [null, WIDE, PHONE_SHOT, { width: 40, height: 30 }]) {
      assert.equal(renderedBox(viewedImageBox(size), column).height, 144);
    }
  }
});

test("the served size follows the read: downscaled preview, rotated original", () => {
  const png = { path: "/w/a.png", width: 4000, height: 2000 };
  assert.deepEqual(servedSize(png, "preview"), { width: 2000, height: 1000 });
  assert.deepEqual(servedSize(png, "original"), { width: 4000, height: 2000 });
  const photo = { path: "C:\\w\\b.JPG", width: 4000, height: 3000, turned: true };
  assert.deepEqual(servedSize(photo, "preview"), { width: 2000, height: 1500 });
  assert.deepEqual(servedSize(photo, "original"), { width: 3000, height: 4000 });
  assert.deepEqual(servedSize({ path: "/w/c.gif", width: 3000, height: 10 }, "preview"), { width: 3000, height: 10 });
  assert.equal(stageRatio(PHONE_SHOT), "1170 / 2532");
  assert.equal(stageRatio(null), undefined);
});

test("an inline picture is sized from its header", () => {
  const png = Buffer.alloc(24);
  png.write("\x89PNG\r\n\x1a\n", "binary");
  png.writeUInt32BE(1920, 16);
  png.writeUInt32BE(1080, 20);
  assert.deepEqual(dataImageSize(`data:image/png;base64,${png.toString("base64")}`), WIDE);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0x01, 0x2c, 0x01, 0x90, 1, 1, 0x11, 0]);
  assert.deepEqual(dataImageSize(`data:image/jpeg;base64,${jpeg.toString("base64")}`), { width: 400, height: 300 });
  assert.equal(dataImageSize("data:image/png;base64,AA=="), null);
  assert.equal(dataImageSize("https://example.test/a.png"), null);
});
