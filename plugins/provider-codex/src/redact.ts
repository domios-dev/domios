const HIDDEN = "[hidden]";
const VALUE = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'<>,;]+)`;
const KEY = "(?:token|secret|api[_-]?key|password|passwd|authorization|credential|cookie|session[_-]?key)";

/** In order: link details, then named secrets, then keys known by their shape, then the person's folder. */
const RULES: [RegExp, string][] = [
  [/\b(https?:\/\/)(?:[^\s/@]*@)?([^\s/?#"')]+)[^\s"')]*/gi,"$1$2"],
  [/\b(bearer|basic)\s+(?!auth)[^\s"'<>,;]+/gi,`$1 ${HIDDEN}`],
  [new RegExp(`("?[\\w.-]*${KEY}"?\\s*[:=]\\s*)${VALUE}`,"gi"),`$1${HIDDEN}`],
  [new RegExp(`(--(?:[a-z0-9-]*-)?(?:token|secret|api-?key|password|passwd|auth)\\s+)${VALUE}`,"gi"),`$1${HIDDEN}`],
  [/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[a-z]-[A-Za-z0-9-]{10,}|AIza[\w-]{20,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/g,HIDDEN],
  [/(?<![\w.~-])(?:(?:\/mnt)?\/[a-z]|[A-Z]:)?[\\/]+(?:Users|home)[\\/]+(?:[^\\/:*?"'<>|\r\n]*[^\\/:*?"'<>|\s](?=[\\/])|[^\s\\/:"',;)]+)/gi,"~"],
];

/** An outside program's words without keys, link details or the name in the person's folder path. */
export function withoutSecrets(value: string): string {
  return RULES.reduce((words,[pattern,safe]) => words.replace(pattern,safe),value);
}
