import { expect, it } from "vitest";
import { toastStackTop } from "./toastPlacement";

it("keeps the stack below visible title and tab controls in its horizontal lane", () => {
  const title = { left: 0, right: 1000, top: 0, bottom: 44, width: 1000, height: 44 };
  const tab = { left: 200, right: 1000, top: 44, bottom: 88, width: 800, height: 44 };
  const otherPane = { ...tab, left: 0, right: 100, bottom: 200 };
  expect(toastStackTop({ left: 600, right: 1000 }, [title, tab, otherPane, { ...tab, height: 0, bottom: 500 }])).toBe(94);
});

it("clears the browser header and toolbar (including Take control) even when wrapped", () => {
  const title = { left: 0, right: 1200, top: 0, bottom: 32, width: 1200, height: 32 };
  const breadcrumb = { left: 240, right: 1200, top: 32, bottom: 64, width: 960, height: 32 };
  const toolbar = { left: 240, right: 1200, top: 64, bottom: 104, width: 960, height: 40 };
  expect(toastStackTop({ left: 780, right: 1200, height: 40 }, [title, breadcrumb, toolbar])).toBe(110);

  const wrappedToolbar = { ...toolbar, bottom: 140, height: 76 };
  expect(toastStackTop({ left: 780, right: 1200, height: 40 }, [title, breadcrumb, wrappedToolbar])).toBe(146);
});

it("avoids floating controls near the top without jumping below distant lower windows", () => {
  const title = { left: 0, right: 1200, top: 0, bottom: 32, width: 1200, height: 32 };
  const distantToolbar = { left: 700, right: 1200, top: 500, bottom: 540, width: 500, height: 40 };
  expect(toastStackTop({ left: 780, right: 1200, height: 40 }, [title, distantToolbar])).toBe(38);

  const nearbyFloatingToolbar = { left: 700, right: 1200, top: 60, bottom: 100, width: 500, height: 40 };
  expect(toastStackTop({ left: 780, right: 1200, height: 40 }, [title, nearbyFloatingToolbar])).toBe(106);
});
