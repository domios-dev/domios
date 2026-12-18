// Which parts of a server's settings may be shown, and how an untouched hidden part comes back.

import { withoutSecrets } from "./redact";

export const MASK = "••••";

export type Raw = Record<string, unknown>;

/** A sentence that may reach the person as it is. */
export class Refusal extends Error {}

export function refuse(message: string): never {
  throw new Refusal(message);
}

export function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const KNOWN_KEY = /(sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[baprs]-[\w-]{10,}|A[KS]IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,}|glpat-[\w-]{16,}|hf_[A-Za-z0-9]{16,}|eyJ[\w-]{10,}(\.[\w-]+)+)/;
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** A host that cannot be the start of a name and password, so a later "@" belongs to the path. */
const PLAIN_HOST = /^(?:[\w-]+(?:\.[\w-]+)+|localhost|\[[^\]]+\])(?::\d+)?(?=\/|$)/;
/** A name with its separator, wherever it sits, and the value that may follow. */
const NAMED = /([A-Za-z0-9_.-]+)(["']?\s*[:=]\s*["']?)/g;
const VALUE = /^(?:\$\{[^}]*\}|\{env:[^}]*\}|[^\s"',;&}])+/;

export function isSecretName(name: string): boolean {
  return /(token|secret|passw|pwd|credential|auth|cookie)/i.test(name) || /key$/i.test(name);
}

export function referencedNames(values: readonly string[]): string[] {
  const names = values.flatMap((value) => [...value.matchAll(REFERENCE)].map((match) => match[1] ?? match[3]));
  return [...new Set(names)];
}

/** Made only of references: it says which variables are read and holds nothing secret itself. */
function isReference(value: string): boolean {
  if (!referencedNames([value]).length) return false;
  return !value.replace(REFERENCE, "").replace(/\b(bearer|basic)\b/gi, "").replace(/[\s:@/]/g, "");
}

/** `${NAME:-default}`; a nested reference is matched at its innermost one. */
const DEFAULT = /(\$\{([A-Za-z_][A-Za-z0-9_]*):-)((?:(?!\$\{)[^}])+)\}/g;

/** A secret value as it may be shown; a reference stays readable, without its default. */
export function hide(value: string): string {
  if (!isReference(value)) return MASK;
  return value.replace(DEFAULT, (_, head: string) => `${head}${MASK}}`);
}

/** Outside a secret key, a default is hidden when its own variable or shape says it is one. */
function hideDefaults(text: string): string {
  return text.replace(DEFAULT, (all, head: string, name: string, fallback: string) =>
    isSecretName(name) || KNOWN_KEY.test(fallback) ? `${head}${MASK}}` : all);
}

export function maskUrl(url: string): string {
  const cut = url.search(/[?#]/);
  const head = cut < 0 ? url : url.slice(0, cut);
  const tail = cut < 0 ? "" : url.slice(cut);
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/is.exec(head);
  let bare = head;
  if (parts) {
    const [, scheme, rest] = parts;
    const at = PLAIN_HOST.test(rest) ? -1 : rest.lastIndexOf("@");
    bare = scheme + (at < 0 ? rest : hide(rest.slice(0, at)) + rest.slice(at));
  }
  bare = bare.replace(/(?<=\/)(?=[^/]*\d)(?=[^/]*[A-Za-z])[A-Za-z0-9_-]{24,}(?=\/|$)/g, MASK);
  return hideDefaults(bare + tail.replace(/=([^&#]+)/g, (_, value: string) => `=${hide(value)}`));
}

/** Hides what follows a secret name. Names are taken one by one, so a nested one is not swallowed. */
function hideNamed(text: string): string {
  const names = new RegExp(NAMED.source, "g");
  let out = "";
  let from = 0;
  for (let match = names.exec(text); match; match = names.exec(text)) {
    // Inside "${NAME:-default}" the colon belongs to the reference.
    if (!isSecretName(match[1]) || text.slice(match.index - 2, match.index) === "${") continue;
    const start = names.lastIndex;
    const value = VALUE.exec(text.slice(start))?.[0];
    if (!value || value.includes(MASK) || /^(bearer|basic)$/i.test(value)) continue;
    const shown = hide(value);
    if (shown === value) continue;
    out += text.slice(from, start) + shown;
    from = start + value.length;
    names.lastIndex = from;
  }
  return out + text.slice(from);
}

/** One argument as it may be shown, given the argument before it. */
export function hideArg(arg: string, previous = ""): string {
  if (/^--?[\w.-]+$/.test(previous) && isSecretName(previous) && !arg.startsWith("-")) return hide(arg);
  const whole = /^([\w.-]+)(=|:(?!\/\/)\s*)(.+)$/s.exec(arg);
  if (whole && isSecretName(whole[1])) return whole[1] + whole[2] + hide(whole[3]);
  const spoken = arg
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, (url) => maskUrl(url))
    .replace(/\b(bearer|basic)(\s+)([^\s"']+)/gi, (_, word: string, gap: string, value: string) =>
      word + gap + hide(value));
  return hideDefaults(hideNamed(spoken).replace(new RegExp(KNOWN_KEY.source, "g"), MASK));
}

export function maskArgs(args: readonly string[]): string[] {
  return args.map((arg, i) => hideArg(arg, args[i - 1] ?? ""));
}

/**
 * The submitted arguments with each untouched hidden one put back. A hidden value returns only
 * inside the same key or address, otherwise only behind the same preceding argument.
 */
export function restoreArgs(next: readonly string[], previous: readonly string[]): string[] {
  const shown = maskArgs(previous);
  if (next.length === shown.length && next.every((arg, i) => arg === shown[i])) return [...previous];
  return next.map((arg, i) => {
    if (!arg.includes(MASK)) return arg;
    const keyed = /^[\w.-]+[=:]|:\/\//.test(arg);
    const matches = shown.flatMap((item, at) =>
      item === arg && (keyed || (shown[at - 1] ?? "") === (next[i - 1] ?? "")) ? [previous[at]] : []);
    if (new Set(matches).size === 1) return matches[0];
    return refuse(`Type the hidden value in argument ${i + 1} again.`);
  });
}

export function restoreUrl(next: string, previous: string | undefined): string {
  if (!next.includes(MASK)) return next;
  if (previous && maskUrl(previous) === next) return previous;
  return refuse("Type the hidden part of the address again.");
}

export function restoreValues(
  draft: ReadonlyArray<{ name: string; value: string | null }> | undefined,
  previous: Record<string, string>,
  what: string,
  valid: RegExp,
): Record<string, string> {
  const out: Record<string, string> = {};
  const has = (record: Record<string, string>, key: string) => Object.prototype.hasOwnProperty.call(record, key);
  for (const { name, value } of draft ?? []) {
    if (!valid.test(name) || name === "__proto__") refuse(`"${name}" is not a usable ${what} name.`);
    if (has(out, name)) refuse(`The ${what} "${name}" is listed twice.`);
    if (value === null && !has(previous, name)) refuse(`Type a value for ${name}.`);
    if (value !== null && value.includes(MASK)) refuse(`Type the value for ${name} again.`);
    out[name] = value ?? previous[name];
  }
  return out;
}

/** An entry as it may be shown: every value that could be a secret is replaced. */
export function maskRaw(raw: unknown, key = ""): unknown {
  if (Array.isArray(raw)) {
    const texts = raw.every((item) => typeof item === "string");
    if (!texts) return raw.map((item) => maskRaw(item));
    // Names of forwarded variables are not values.
    return key === "env_vars" ? raw : maskArgs(raw as string[]);
  }
  if (isRecord(raw)) {
    // A table such as env_http_headers holds variable names, not values.
    if (/^env_/i.test(key)) return raw;
    const values = /^(env|environment|headers|http_headers)$/i.test(key);
    return Object.fromEntries(Object.entries(raw).map(([name, item]) => [
      name,
      values && typeof item === "string" ? hide(item) : maskRaw(item, name),
    ]));
  }
  if (typeof raw !== "string") return raw;
  if (/^url$/i.test(key)) return maskUrl(raw);
  if (key === "command") return hideArg(raw);
  // A field that only names an environment variable holds no value of its own.
  if (/env_?(var|headers?)/i.test(key)) return raw;
  return isSecretName(key) || KNOWN_KEY.test(raw) ? hide(raw) : hideDefaults(raw);
}

/** A server's own words with everything that could be a key taken out. */
export function safeOutput(text: string, hidden: readonly string[]): string {
  let out = text;
  for (const value of [...hidden].sort((a, b) => b.length - a.length)) {
    if (value.length >= 4) out = out.split(value).join(MASK);
  }
  return out.split("\n").map((line) => withoutSecrets(line.trimEnd())).filter(Boolean).slice(-20).join("\n").slice(-4000);
}
