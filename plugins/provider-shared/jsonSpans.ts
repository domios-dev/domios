// Changes one member of a JSON file and leaves every other byte as it was, so number spellings,
// key order and layout survive. The text must already parse as JSON.

import { refuse } from "./mcpSecrets";

interface Member { key: string; keyStart: number; valueStart: number; valueEnd: number }
interface ObjectSpan { open: number; close: number; members: Member[] }

function skipSpace(text: string, at: number): number {
  let i = at;
  while (/\s/.test(text[i] ?? "")) i += 1;
  return i;
}

function stringEnd(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

function valueEnd(text: string, at: number): number {
  if (text[at] === '"') return stringEnd(text, at);
  if (text[at] === "{" || text[at] === "[") {
    let depth = 0;
    for (let i = at; i < text.length; i += 1) {
      const c = text[i];
      if (c === '"') i = stringEnd(text, i) - 1;
      else if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (!depth) return i + 1;
      }
    }
    return text.length;
  }
  let i = at;
  while (i < text.length && !/[\s,}\]]/.test(text[i])) i += 1;
  return i;
}

function objectAt(text: string, open: number): ObjectSpan {
  const members: Member[] = [];
  let at = skipSpace(text, open + 1);
  while (text[at] === '"') {
    const keyEnd = stringEnd(text, at);
    const valueStart = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const end = valueEnd(text, valueStart);
    members.push({ key: JSON.parse(text.slice(at, keyEnd)) as string, keyStart: at, valueStart, valueEnd: end });
    at = skipSpace(text, end);
    if (text[at] === ",") at = skipSpace(text, at + 1);
  }
  return { open, close: at, members };
}

/** As JSON.parse does, the last member of a repeated key counts. */
function memberOf(object: ObjectSpan, key: string): number {
  for (let i = object.members.length - 1; i >= 0; i -= 1) if (object.members[i].key === key) return i;
  return -1;
}

/** Sets `name` inside the object at `path` to `value`, or removes it when `value` is null. */
export function editJsonMember(text: string, path: readonly string[], name: string, value: object | null): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
  let object = objectAt(text, skipSpace(text, 0));
  let depth = 0;
  for (; depth < path.length; depth += 1) {
    const at = memberOf(object, path[depth]);
    if (at < 0) break;
    const { valueStart } = object.members[at];
    if (text[valueStart] !== "{") refuse(`The settings file holds something else under "${path[depth]}". Edit it by hand.`);
    object = objectAt(text, valueStart);
  }
  // Parents the file does not have yet are written around the entry.
  const missing = path.slice(depth);
  const key = missing.length ? missing[0] : name;
  const compact = object.members.length > 0 && !text.slice(object.open, object.close).includes("\n");
  const indentOf = (at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1))![0];
  const write = (item: unknown, indent: string) =>
    compact ? JSON.stringify(item) : JSON.stringify(item, null, unit).replace(/\n/g, eol + indent);
  const found = memberOf(object, key);

  if (value === null) {
    if (missing.length || found < 0) return text;
    const member = object.members[found];
    const next = object.members[found + 1];
    const previous = object.members[found - 1];
    const [from, to] = next
      ? [member.keyStart, next.keyStart]
      : previous ? [previous.valueEnd, member.valueEnd] : [object.open + 1, object.close];
    const out = text.slice(0, from) + text.slice(to);
    // A repeated key would otherwise bring the entry back.
    return object.members.filter((item) => item.key === key).length > 1 ? editJsonMember(out, path, name, null) : out;
  }

  const item: unknown = missing.length
    ? missing.slice(1).reduceRight<unknown>((inner, part) => ({ [part]: inner }), { [name]: value })
    : value;
  if (found >= 0) {
    const member = object.members[found];
    return text.slice(0, member.valueStart) + write(item, indentOf(member.keyStart)) + text.slice(member.valueEnd);
  }
  const last = object.members[object.members.length - 1];
  const outer = indentOf(object.open);
  const indent = last ? indentOf(last.keyStart) : outer + unit;
  const added = `${JSON.stringify(key)}:${compact ? "" : " "}${write(item, indent)}`;
  if (last) return `${text.slice(0, last.valueEnd)},${compact ? "" : eol + indent}${added}${text.slice(last.valueEnd)}`;
  return `${text.slice(0, object.open + 1)}${eol}${indent}${added}${eol}${outer}${text.slice(object.close)}`;
}
