import type { MediaSize } from "./mediaSizeModel";

/** Base64 characters read from a picture's start; a multiple of four. */
const HEAD_CHARS = 87_384;

function jpegSize(bytes: Uint8Array, word: (at: number) => number): MediaSize | null {
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: word(at + 5), width: word(at + 7) };
    }
    at += 2 + (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8) ? 0 : word(at + 2));
  }
  return null;
}

/** The size a `data:image/…;base64` URL declares in its header, without decoding the picture. */
export function dataImageSize(src: string): MediaSize | null {
  const head = /^data:image\/[\w.+-]+;base64,/.exec(src)?.[0];
  if (!head) return null;
  let binary: string;
  try {
    const chars = src.slice(head.length, head.length + HEAD_CHARS);
    binary = atob(chars.slice(0, chars.length - (chars.length % 4)));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const word = (at: number) => (bytes[at] << 8) | bytes[at + 1];
  const little = (at: number, count: number) => bytes.slice(at, at + count).reduceRight((value, byte) => value * 256 + byte, 0);
  const tag = (at: number, text: string) => binary.startsWith(text, at);
  let size: MediaSize | null = null;
  if (tag(0, "\x89PNG") && bytes.length >= 24) size = { width: word(16) * 65536 + word(18), height: word(20) * 65536 + word(22) };
  else if (tag(0, "GIF8") && bytes.length >= 10) size = { width: little(6, 2), height: little(8, 2) };
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) size = jpegSize(bytes, word);
  else if (tag(0, "RIFF") && tag(8, "WEBP") && bytes.length >= 30) {
    if (tag(12, "VP8X")) size = { width: little(24, 3) + 1, height: little(27, 3) + 1 };
    else if (tag(12, "VP8 ")) size = { width: little(26, 2) & 0x3fff, height: little(28, 2) & 0x3fff };
    else if (tag(12, "VP8L")) {
      const bits = little(21, 4);
      size = { width: (bits & 0x3fff) + 1, height: (Math.floor(bits / 16384) & 0x3fff) + 1 };
    }
  }
  return size && size.width > 0 && size.height > 0 ? size : null;
}
