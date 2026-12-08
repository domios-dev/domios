interface EdgePatterns {
  leading: RegExp;
  lastContent: RegExp;
}

const patterns = new Map<string, EdgePatterns>();

// Linear equivalent of `row.replace(/^[\s<glyphs>]+|[\s<glyphs>]+$/g, "")`: that
// regex retried its trailing branch from every interior position (quadratic).
// `[^E][E]*$` starts only at a non-edge character, so each edge run is scanned once.
export function trimFrameEdges(row: string, glyphs: string): string {
  const { leading, lastContent } = edgePatterns(glyphs);
  leading.lastIndex = 0;
  const lead = leading.exec(row);
  const start = lead ? lead[0].length : 0;
  if (start === row.length) return "";
  const last = lastContent.exec(row);
  const end = last ? last.index + 1 : row.length;
  return start === 0 && end === row.length ? row : row.slice(start, end);
}

function edgePatterns(glyphs: string): EdgePatterns {
  let found = patterns.get(glyphs);
  if (!found) {
    found = {
      leading: new RegExp(`[\\s${glyphs}]+`, "y"),
      lastContent: new RegExp(`[^\\s${glyphs}][\\s${glyphs}]*$`),
    };
    patterns.set(glyphs, found);
  }
  return found;
}
