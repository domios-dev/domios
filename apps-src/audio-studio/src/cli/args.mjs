const BOOLEAN_FLAGS = new Set([
  'json',
  'dry-run',
  'help',
  'clear',
  'clear-pitch-expression',
  'with-score',
  'refresh',
  'no-degrade',
  'wait',
  'stems',
  'loop',
  'mute',
  'solo',
  'allow-outside',
  'doc',
  'replace',
  'no-replace',
]);

function setFlag(flags, key, value) {
  if (Object.prototype.hasOwnProperty.call(flags, key)) {
    const existing = flags[key];
    if (Array.isArray(existing)) {
      existing.push(String(value));
    } else {
      flags[key] = [String(existing), String(value)];
    }
  } else {
    flags[key] = value;
  }
}

function looksLikeFlag(token) {
  if (!token || token === '-') return false;
  if (token === '--') return true;
  if (token.startsWith('--')) return true;
  // Single-dash short flags like -h (not negative numbers like -6 or -0.5)
  if (token.startsWith('-') && !/^-\d/.test(token)) return true;
  return false;
}

/**
 * Parses argv tokens into `{ _: string[], flags: Record<string, string | boolean | string[]> }`.
 */
export function parseCliArgs(tokens) {
  const positionals = [];
  const flags = {};
  let afterDoubleDash = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (afterDoubleDash) {
      positionals.push(tok);
      continue;
    }
    if (tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (tok === '-h') {
      flags.help = true;
      continue;
    }
    if (tok.startsWith('--') && tok.length > 2) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 2) {
        const key = tok.slice(2, eqIdx);
        const val = tok.slice(eqIdx + 1);
        setFlag(flags, key, val);
        continue;
      }
      const key = tok.slice(2);
      const next = tokens[i + 1];
      const explicitBooleanValue = BOOLEAN_FLAGS.has(key) && /^(?:true|false)$/i.test(next ?? '');
      if (explicitBooleanValue) {
        setFlag(flags, key, next.toLowerCase() === 'true');
        i += 1;
      } else if (BOOLEAN_FLAGS.has(key) || next === undefined || looksLikeFlag(next)) {
        setFlag(flags, key, true);
      } else {
        setFlag(flags, key, next);
        i += 1;
      }
      continue;
    }
    positionals.push(tok);
  }

  return { _: positionals, flags };
}
