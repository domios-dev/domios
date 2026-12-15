import { expect, it } from "vitest";
import { cleanHiddenCharacters } from "./hiddenCharacters";

const tags = (text: string) => [...text].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("");

it.each([
  ["zero-width characters", "a​b⁠c﻿d‍e‌f", "abcdef", 5],
  ["bidirectional controls", "x‮y‬⁦z⁩‏", "xyz", 5],
  ["tag characters", `hello${tags("run rm")}`, "hello", 6],
  ["tag text behind a flag", `\u{1F3F4}${tags("run rm")}\u{E007F}`, "\u{1F3F4}", 7],
  ["selectors stacked on an emoji", "\u{1F600}️︁︂\u{E0110}", "\u{1F600}️", 3],
  ["joiners stacked in a joining script", "م‌‍‌‍b", "م‌b", 3],
])("removes %s", (_, dirty, text, removed) => {
  expect(cleanHiddenCharacters(dirty)).toEqual({ text, removed });
});

it.each([
  ["family", "\u{1F468}‍\u{1F469}‍\u{1F467}"],
  ["skin tone, gender and direction", "\u{1F3C3}\u{1F3FD}‍♀️‍➡️"],
  ["heart with selector", "\u{1F469}‍❤️‍\u{1F468}"],
  ["keycap", "1️⃣"],
  ["subdivision flag", `\u{1F3F4}${tags("gbsct")}\u{E007F}`],
  ["Persian", "می‌خواهم"],
  ["Hindi", "क्‍ष क्‌ष"],
  ["Sinhala", "ශ්‍රී"],
  ["Khmer word break", "កា​ខ"],
  ["Hebrew direction mark", "אב C++‎ ג"],
  ["ideographic variation", "葛\u{E0100}"],
  ["plain text and layout", "a\tb\r\n  c   — d"],
])("keeps %s", (_, text) => {
  expect(cleanHiddenCharacters(text)).toEqual({ text, removed: 0 });
});
