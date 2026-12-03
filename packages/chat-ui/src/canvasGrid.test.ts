import assert from "node:assert/strict";
import { test } from "node:test";
import { canvasGrid } from "./canvasGrid";

test("dots keep quiet readable screen spacing, small radius, and low-zoom fade across the camera zoom range", () => {
  for (const scale of [0.0001, 0.001, 0.01, 0.1, 0.25, 0.46, 0.75, 1, 2, 4, 8]) {
    const grid = canvasGrid({ x: 50, y: -20, scale });
    assert(grid.spacing >= 20 && grid.spacing < 40, `readable spacing at ${scale}: ${grid.spacing}`);
    assert(grid.radius >= 0.75 && grid.radius <= 1.1, `quiet radius at ${scale}: ${grid.radius}`);
    assert(grid.opacity >= 0.35 && grid.opacity <= 1, `bounded opacity at ${scale}: ${grid.opacity}`);
    assert(Math.abs(grid.x + grid.spacing / 2 - 50) < 1e-9);
    assert(Math.abs(grid.y + grid.spacing / 2 + 20) < 1e-9);
  }
  assert.equal(canvasGrid({ x: 0, y: 0, scale: 1 }).spacing, 32);
  assert.equal(canvasGrid({ x: 0, y: 0, scale: 1 }).opacity, 1);
  assert.equal(canvasGrid({ x: 0, y: 0, scale: 0.46 }).spacing, 32 * 0.46 * 2);
  assert(canvasGrid({ x: 0, y: 0, scale: 0.25 }).opacity < canvasGrid({ x: 0, y: 0, scale: 0.5 }).opacity);
  assert(canvasGrid({ x: 0, y: 0, scale: 0.5 }).opacity < canvasGrid({ x: 0, y: 0, scale: 1 }).opacity);
});

test("adaptive dots remain attached to the camera origin and pan by the camera delta", () => {
  const before = canvasGrid({ x: -100, y: 70, scale: 0.46 });
  const after = canvasGrid({ x: -60, y: 45, scale: 0.46 });
  assert.equal(after.x - before.x, 40);
  assert.equal(after.y - before.y, -25);
  assert.equal(after.spacing, before.spacing);
});
