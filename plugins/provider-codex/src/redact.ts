const HIDDEN = "[hidden]";
const VALUE = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)`;
const SECRET = "(?:token|secret|api[_-]?key|access[_-]?key|session[_-]?key|(?<![a-z])key|pass(?:word|wd|phrase)?|pwd|credential)";
const FOLDER = String.raw`[^\s\\/:*?"'<>|,;)]+`;

/** In order: header values, named values, known keys, then the person's folder. */
const RULES: [RegExp, string][] = [
  [/\b((?:proxy-)?authorization|(?:set-)?cookie)(["']?\s*[:=]\s*["']?)[^\r\n"']+/gi,`$1$2${HIDDEN}`],
  [/\b(bearer)\s+(?!auth|token)[^\s"'<>,;]+/gi,`$1 ${HIDDEN}`],
  [new RegExp(`("?[\\w.-]*${SECRET}"?\\s*[:=]\\s*)${VALUE}`,"gi"),`$1${HIDDEN}`],
  [new RegExp(`(--(?:[a-z0-9-]*-)?(?:${SECRET}|auth)\\s+)${VALUE}`,"gi"),`$1${HIDDEN}`],
  [new RegExp(String.raw`\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[baprs]-[\w-]{10,}|${["AI","za"].join("")}[\w-]{20,}|A[KS]IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,}|glpat-[\w-]{16,}|hf_[A-Za-z0-9]{16,}|eyJ[\w-]{10,}(?:\.[\w-]+)+)`,"g"),HIDDEN],
  // A name may have spaces, so it runs to the next separator; without one only a likely name is taken.
  [new RegExp(String.raw`(?<![\w.~-])(?:(?:\/mnt)?\/[a-z]|[A-Za-z]:)?[\\/]+(?:[Uu]sers|home)[\\/]+${FOLDER}(?: [^\s\\/:*?"'<>|]+){0,3}(?=[\\/])`,"g"),"~"],
  [new RegExp(String.raw`(?<!\w)[A-Za-z]:[\\/]+[Uu]sers[\\/]+${FOLDER}(?: [A-Z][a-z][\w-]*){0,2}(?: [a-z][\w-]*(?=$|["'\r\n,;:.)]))?`,"g"),"~"],
  [new RegExp(String.raw`(?<![\w.~-])(?:(?:\/mnt)?\/[a-z])?[\\/]+(?:[Uu]sers|home)[\\/]+${FOLDER}`,"g"),"~"],
];

/** A host that cannot be the start of a name and password, so a later "@" belongs to the path. */
const PLAIN_HOST = /^(?:[\w-]+(?:\.[\w-]+)+|(?:localhost|\d+(?:\.\d+){3})(?::\d+)?)(?=[/?#])/;

/** Leaves scheme and host of every address; a password may itself contain "/". */
function cutAddresses(value: string): string {
  return value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(\S*)/gi,(_,scheme: string,rest: string) => {
    const address = PLAIN_HOST.test(rest) ? rest : rest.slice(rest.lastIndexOf("@") + 1);
    const host = /^[^/?#"'<>)]*/.exec(address)![0];
    return scheme + host + cutAddresses(address.slice(/^[^"'<>)]*/.exec(address)![0].length));
  });
}

/** "Token expired" is a sentence, "Token AbCd1234" is a key. */
function hideSpokenKeys(value: string): string {
  return value.replace(/\b(token|api-?key|pat|basic|digest)\s+([^\s"'<>,;]{4,})/gi,(all,name: string,word: string) =>
    /[\d=+_]|[a-z][A-Z]/.test(word) || word.length >= 20 ? `${name} ${HIDDEN}` : all);
}

/** An outside program's sentence without addresses' details, header values, keys or the person's folder. */
export function withoutSecrets(value: string): string {
  const paths = value.replace(/\bfile:\/\/(?:\/(?=[a-z]:)|(?=\/))/gi,"");
  return RULES.reduce((words,[pattern,safe]) => words.replace(pattern,safe),hideSpokenKeys(cutAddresses(paths)));
}
