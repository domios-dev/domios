import assert from "node:assert/strict";
import { trimFrameEdges } from "../src/frameEdges";

// The replaced regex is the oracle: the linear trim must agree on every row shape.
const GLYPH_SETS = ["│┃║─━═", "│┃║╭╮╰╯┌┐└┘╔╗╚╝─━═"];
const ALPHABET = [" ", "\t", " ", " ", "　", "﻿", "\r", "\n", "\u0085", " ", " ", "😀","​",
  "│", "║", "─", "━", "╭", "╯", "┐", "a", "Z", "1", "?", ":", "❯", "\\", "[", "]", "^", "-"];

function oracle(row: string, glyphs: string): string {
  const edge = `[\\s${glyphs}]`;
  return row.replace(new RegExp(`^${edge}+|${edge}+$`, "g"), "");
}

let seed = 0x9e3779b9;
function next(limit: number): number {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % limit;
}

let cases = 0;
for (const glyphs of GLYPH_SETS) {
  for (const row of ["", " ", "│", "─────", " │ text │ ", "│  a  b  │", "x", "  ╭─ Title ─╮  "]) {
    assert.equal(trimFrameEdges(row, glyphs), oracle(row, glyphs), JSON.stringify(row));
    cases++;
  }
  for (let i = 0; i < 20000; i++) {
    let row = "";
    const length = next(24);
    for (let j = 0; j < length; j++) row += ALPHABET[next(ALPHABET.length)];
    assert.equal(trimFrameEdges(row, glyphs), oracle(row, glyphs), JSON.stringify(row));
    cases++;
  }
}
console.log(`  ✓ trimFrameEdges matches the regex oracle on ${cases} rows`);
