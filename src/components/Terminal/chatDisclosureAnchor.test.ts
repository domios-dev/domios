import assert from "node:assert/strict";
import { test } from "node:test";
import { chatDisclosureAnchorShift } from "./chatDisclosureAnchor";

test("expanding anchors the row start so downward body growth produces zero shift", () => {
  const shift = chatDisclosureAnchorShift(
    {
      intent: "expand",
      toggleContentTop: 22100,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 1134,
      toggleNearBottom: true,
    },
    {
      toggleContentTop: 25872,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 4906,
    },
  );
  assert.equal(shift, 0);
});

test("expanding still compensates layout shifts that happen above the expanded row", () => {
  const shift = chatDisclosureAnchorShift(
    {
      intent: "expand",
      toggleContentTop: 22100,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 1134,
      toggleNearBottom: true,
    },
    {
      toggleContentTop: 25952,
      rowTop: 21080,
      rowContentTop: 21080,
      rowHeight: 4906,
    },
  );
  assert.equal(shift, 80);
});

test("collapsing a bottom toggle anchors the toggle position directly", () => {
  const shift = chatDisclosureAnchorShift(
    {
      intent: "collapse",
      toggleContentTop: 23676.7,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 2710.7,
      toggleNearBottom: true,
    },
    {
      toggleContentTop: 22100,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 1134,
    },
  );
  assert.equal(Number(shift?.toFixed(2)), -1576.7);
});

test("collapsing a header-top toggle keeps shift at zero", () => {
  const shift = chatDisclosureAnchorShift(
    {
      intent: "collapse",
      toggleContentTop: 21012,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 1800,
      toggleNearBottom: false,
    },
    {
      toggleContentTop: 21012,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 84,
    },
  );
  assert.equal(shift, 0);
});

test("collapsing falls back to the row edge near the toggle when the toggle remounts", () => {
  const bottomShift = chatDisclosureAnchorShift(
    {
      intent: "collapse",
      toggleContentTop: 23670,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 2700,
      toggleNearBottom: true,
    },
    {
      toggleContentTop: null,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 1134,
    },
  );
  assert.equal(bottomShift, -1566);

  const topShift = chatDisclosureAnchorShift(
    {
      intent: "collapse",
      toggleContentTop: 21010,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 1800,
      toggleNearBottom: false,
    },
    {
      toggleContentTop: null,
      rowTop: 21000,
      rowContentTop: 21000,
      rowHeight: 84,
    },
  );
  assert.equal(topShift, 0);
});
