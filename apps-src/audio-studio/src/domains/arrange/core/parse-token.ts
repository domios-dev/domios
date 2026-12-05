interface Token {
  text: string;
  col: number; // 1-based column
}

/**
 * Strips trailing ` # ` annotation outside double-quoted strings and tokenizes keeping exact 1-based column offsets.
 */
export function tokenizeLine(rawLine: string): { tokens: Token[]; unterminatedQuoteCol?: number } {
  const tokens: Token[] = [];
  let i = 0;
  const len = rawLine.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && (rawLine[i] === ' ' || rawLine[i] === '\t')) i++;
    if (i >= len) break;

    // Trailing annotation: space-hash-space (or space-hash at EOL)
    if (rawLine[i] === '#' && (i === 0 || rawLine[i - 1] === ' ' || rawLine[i - 1] === '\t')) {
      if (i + 1 >= len || rawLine[i + 1] === ' ' || rawLine[i + 1] === '\t') {
        break;
      }
    }

    const start = i;
    if (rawLine[i] === '"') {
      i++;
      let closed = false;
      while (i < len) {
        if (rawLine[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (rawLine[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { tokens, unterminatedQuoteCol: start + 1 };
      }
      tokens.push({ text: rawLine.slice(start, i), col: start + 1 });
    } else {
      while (i < len && rawLine[i] !== ' ' && rawLine[i] !== '\t') {
        i++;
      }
      tokens.push({ text: rawLine.slice(start, i), col: start + 1 });
    }
  }

  return { tokens };
}

