const HIDDEN = /[­؜​-‏‪-‮⁠-⁯︀-️﻿￹-￻\u{E0000}-\u{E0FFF}]/u;
// Drawn subdivision flags, then runs nothing visible needs, then single characters whose neighbours decide.
const HIDDEN_RUN = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}|[­‪-‮⁠-⁯﻿￹-￻\u{E0000}-\u{E00FF}\u{E01F0}-\u{E0FFF}]+|([؜​-‏︀-️\u{E0100}-\u{E01EF}])/gu;

const JOINER_SCRIPT = /[\p{scx=Arabic}\p{scx=Syriac}\p{scx=Mongolian}\p{scx=Nko}\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Tibetan}\p{scx=Balinese}\p{scx=Javanese}\p{scx=Chakma}]/u;
const UNSPACED_SCRIPT = /[\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Tibetan}]/u;
const RTL_SCRIPT = /[\p{sc=Arabic}\p{sc=Hebrew}\p{sc=Syriac}\p{sc=Thaana}\p{sc=Nko}]/u;
const EMOJI_PART = /[\p{Extended_Pictographic}\p{Emoji_Modifier}️]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SELECTOR_BASE = /[\p{Emoji}\p{Ideographic}\p{Sm}\p{sc=Myanmar}]/u;
const IDEOGRAPH = /\p{Ideographic}/u;

function characterBefore(text: string, index: number): string {
  const low = text.charCodeAt(index - 1);
  return text.slice(Math.max(0, low >= 0xdc00 && low <= 0xdfff ? index - 2 : index - 1), index);
}

function characterAt(text: string, index: number): string {
  const code = text.codePointAt(index);
  return code === undefined ? "" : String.fromCodePoint(code);
}

function usedByNeighbours(mark: string, before: string, after: string, hasRtl: () => boolean): boolean {
  if (mark === "‍" && EMOJI_PART.test(before) && PICTOGRAPH.test(after)) return true;
  if (HIDDEN.test(before)) return false;
  if (mark === "‌" || mark === "‍") return JOINER_SCRIPT.test(before) || JOINER_SCRIPT.test(after);
  if (mark === "​") return UNSPACED_SCRIPT.test(before) && UNSPACED_SCRIPT.test(after);
  if (mark === "‎" || mark === "‏" || mark === "؜") return hasRtl();
  return (mark.length === 1 ? SELECTOR_BASE : IDEOGRAPH).test(before);
}

/** Drops invisible characters, keeping the ones emoji and joining or right-to-left scripts need. Clean text costs one scan. */
export function cleanHiddenCharacters(text: string): { text: string; removed: number } {
  if (!HIDDEN.test(text)) return { text, removed: 0 };
  let removed = 0;
  let rtl: boolean | undefined;
  const hasRtl = () => rtl ??= RTL_SCRIPT.test(text);
  const cleaned = text.replace(HIDDEN_RUN, (match: string, mark: string | undefined, index: number) => {
    if (match.startsWith("\u{1F3F4}")) return match;
    if (mark && usedByNeighbours(mark, characterBefore(text, index), characterAt(text, index + mark.length), hasRtl)) return match;
    for (const _ of match) removed += 1;
    return "";
  });
  return { text: cleaned, removed };
}
