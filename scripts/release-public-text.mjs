// Caller: scripts sync-release-notes.mjs, ci-workflow-api.mjs, release-train.mjs; skill github-release
// Public release text is written in English; Cyrillic there means the owner's chat was quoted.
const CYRILLIC = /[Ѐ-ԯ]/;

export function publicTextErrors(text) {
  return String(text ?? '').split(/\r?\n/).flatMap((line, index) => (CYRILLIC.test(line) ? [index + 1] : []));
}

export function assertPublicText(text, label) {
  const lines = publicTextErrors(text);
  if (lines.length) {
    throw new Error(`${label} has Cyrillic text on line ${lines.join(', ')}; the owner's chat is never quoted ` +
      'in a PR, release or issue text: paraphrase it in English');
  }
  return text;
}
