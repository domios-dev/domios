/** Preview only: the original body remains the copy and delivery source. */
export function communicationPreview(text: string, fallback: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(?:#{1,6}\s|(?:plan|task|status|branch|sha):\s|```|~~~|<\/?(?:domios|tip)\b)/i.test(line)) continue;
    const hash = /^[a-f0-9]{7,40}(?=\s|$)/i.exec(line)?.[0];
    const content = hash && /[a-f]/i.test(hash) && /\d/.test(hash) ? line.slice(hash.length).trimStart() : line;
    const plain = content.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/^(?:>\s*|[-*+]\s+|\d+[.)]\s+)+/, "").replace(/[*_`~]/g, "").trim();
    if (plain) return plain.slice(0, 240);
  }
  return fallback;
}
