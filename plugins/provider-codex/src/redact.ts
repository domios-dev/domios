const HIDDEN = "[hidden]";
const VALUE = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)`;
const SECRET = "(?:token|secret|api[_-]?key|password|passwd|credential|session[_-]?key)";

/** In order: addresses, header values, named values, then the person's folder. */
const RULES: [RegExp, string][] = [
  [/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#"'<>]*@)?([^\s/?#"'<>)]*)[^\s"'<>)]*/gi,"$1$2"],
  [/\b((?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]+)(["']?\s*[:=]\s*["']?)[^\r\n"']+/gi,`$1$2${HIDDEN}`],
  [/\b(bearer|basic|digest)\s+(?!auth|token)[^\s"'<>,;]+/gi,`$1 ${HIDDEN}`],
  [/\b(token|api-?key|pat)\s+(?=[^\s"'<>,;]*[\d=+/_])[^\s"'<>,;]+/gi,`$1 ${HIDDEN}`],
  [new RegExp(`("?[\\w.-]*${SECRET}"?\\s*[:=]\\s*)${VALUE}`,"gi"),`$1${HIDDEN}`],
  [new RegExp(`(--(?:[a-z0-9-]*-)?(?:${SECRET}|auth)\\s+)${VALUE}`,"gi"),`$1${HIDDEN}`],
  [new RegExp(`\\b([A-Z][A-Z0-9_]+=)${VALUE}`,"g"),`$1${HIDDEN}`],
  // A name may have spaces; at the end of a path only capitalised words after it can belong to it.
  [/(?<![\w.~-])(?:(?:\/mnt)?\/[a-z]|[A-Za-z]:)?[\\/]+(?:[Uu]sers|home)[\\/]+[^\s\\/:*?"'<>|,;)]+(?: [^\s\\/:*?"'<>|]+){0,3}(?=[\\/])/g,"~"],
  [/(?<!\w)[A-Za-z]:[\\/]+[Uu]sers[\\/]+[^\s\\/:*?"'<>|,;)]+(?: [A-Z][a-z][\w-]*){0,2}/g,"~"],
  [/(?<![\w.~-])(?:(?:\/mnt)?\/[a-z])?[\\/]+(?:[Uu]sers|home)[\\/]+[^\s\\/:*?"'<>|,;)]+/g,"~"],
];

/** A long run with digits is a key or an id, whoever issued it. */
function random(word: string): boolean {
  return word.split(/[^A-Za-z0-9+=]+/).some(part => part.length >= 12 && /\d/.test(part));
}

/** An outside program's sentence without addresses' details, header values, keys or the person's folder. */
export function withoutSecrets(value: string): string {
  return RULES.reduce((words,[pattern,safe]) => words.replace(pattern,safe),value)
    .replace(/[^\s"'<>,;:()[\]{}|]{12,}/g,word => random(word) ? HIDDEN : word);
}
