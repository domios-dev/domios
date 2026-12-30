/** The host replaces an image body with this bounded metadata marker, never with image bytes. */
export function omittedImageBytes(value: string | null | undefined): number | null {
  if (!value || value.length > 160) return null;
  const match = /^(?:data:image\/[a-zA-Z0-9.+-]+;base64,)?\[image omitted: ([0-9]+) bytes\]$/.exec(value);
  if (!match) return null;
  const bytes = Number(match[1]);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}
