// TOML read and table-level rewrite that keeps every byte outside the replaced tables.

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
export type TomlTable = { [key: string]: TomlValue };

interface Section {
  path: string[];
  start: number;
  /** Where the lines after the header begin. */
  body: number;
  end: number;
  keys: Array<{ name: string; valueStart: number; valueEnd: number }>;
}

const BARE = /^[A-Za-z0-9_-]+/;
const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\", e: "\x1b" };

class Reader {
  at = 0;
  comments = 0;
  constructor(readonly text: string) {}

  fail(): never {
    const line = this.text.slice(0, this.at).split("\n").length;
    throw new Error(`The settings file has a TOML error near line ${line}.`);
  }

  space(newlines: boolean): void {
    for (;;) {
      const c = this.text[this.at];
      if (c === " " || c === "\t" || c === "\r" || (newlines && c === "\n")) this.at += 1;
      else if (c === "#") {
        this.comments += 1;
        while (this.at < this.text.length && this.text[this.at] !== "\n") this.at += 1;
      } else return;
    }
  }

  expect(c: string): void {
    if (this.text[this.at] !== c) this.fail();
    this.at += 1;
  }

  key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.space(false);
      const c = this.text[this.at];
      if (c === '"' || c === "'") parts.push(this.string());
      else {
        const bare = BARE.exec(this.text.slice(this.at, this.at + 256));
        if (!bare) this.fail();
        parts.push(bare[0]);
        this.at += bare[0].length;
      }
      this.space(false);
      if (this.text[this.at] !== ".") return parts;
      this.at += 1;
    }
  }

  string(): string {
    const quote = this.text[this.at];
    const triple = this.text.startsWith(quote.repeat(3), this.at);
    this.at += triple ? 3 : 1;
    if (triple && this.text[this.at] === "\r") this.at += 1;
    if (triple && this.text[this.at] === "\n") this.at += 1;
    let out = "";
    while (this.at < this.text.length) {
      if (this.text.startsWith(triple ? quote.repeat(3) : quote, this.at)) {
        this.at += triple ? 3 : 1;
        // Up to two quotes may close a multiline string's own content.
        while (triple && this.text[this.at] === quote) { out += quote; this.at += 1; }
        return out;
      }
      const c = this.text[this.at];
      if (!triple && c === "\n") this.fail();
      if (c !== "\\" || quote === "'") { out += c; this.at += 1; continue; }
      const next = this.text[this.at + 1];
      if (next === "u" || next === "U") {
        const size = next === "u" ? 4 : 8;
        const code = parseInt(this.text.slice(this.at + 2, this.at + 2 + size), 16);
        if (Number.isNaN(code)) this.fail();
        out += String.fromCodePoint(code);
        this.at += 2 + size;
      } else if (triple && /\s/.test(next)) {
        this.at += 1;
        while (/\s/.test(this.text[this.at] ?? "")) this.at += 1;
      } else {
        if (!(next in ESCAPES)) this.fail();
        out += ESCAPES[next];
        this.at += 2;
      }
    }
    return this.fail();
  }

  value(): TomlValue {
    this.space(false);
    const c = this.text[this.at];
    if (c === '"' || c === "'") return this.string();
    if (c === "[") {
      this.at += 1;
      const items: TomlValue[] = [];
      for (;;) {
        this.space(true);
        if (this.text[this.at] === "]") { this.at += 1; return items; }
        items.push(this.value());
        this.space(true);
        if (this.text[this.at] === ",") this.at += 1;
        else if (this.text[this.at] !== "]") this.fail();
      }
    }
    if (c === "{") {
      this.at += 1;
      const table: TomlTable = {};
      for (;;) {
        this.space(true);
        if (this.text[this.at] === "}") { this.at += 1; return table; }
        const key = this.key();
        this.expect("=");
        assign(table, key, this.value());
        this.space(true);
        if (this.text[this.at] === ",") this.at += 1;
        else if (this.text[this.at] !== "}") this.fail();
      }
    }
    const word = /^[^,\]}#\r\n]+/.exec(this.text.slice(this.at, this.at + 128))?.[0].trimEnd() ?? "";
    if (!word) this.fail();
    this.at += word.length;
    if (word === "true" || word === "false") return word === "true";
    const number = Number(word.replace(/_/g, ""));
    // Dates, inf and nan are only ever carried through, so their spelling is kept.
    return Number.isFinite(number) ? number : word;
  }
}

function assign(root: TomlTable, path: string[], value: TomlValue): void {
  let table = root;
  for (const part of path.slice(0, -1)) table = child(table, part);
  Object.defineProperty(table, path[path.length - 1], { value, enumerable: true, writable: true, configurable: true });
}

function child(table: TomlTable, key: string): TomlTable {
  const current = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
  const last = Array.isArray(current) ? current[current.length - 1] : current;
  if (last !== undefined && typeof last === "object" && !Array.isArray(last)) return last;
  const next: TomlTable = {};
  Object.defineProperty(table, key, { value: next, enumerable: true, writable: true, configurable: true });
  return next;
}

/** The parsed values, and where each table's own header and lines sit in the text. */
export function readToml(text: string): { data: TomlTable; sections: Section[]; comments: number } {
  const reader = new Reader(text);
  const data: TomlTable = {};
  const sections: Section[] = [];
  let table = data;
  let section: Section | undefined;
  for (;;) {
    reader.space(true);
    if (reader.at >= text.length) return { data, sections, comments: reader.comments };
    const start = text.lastIndexOf("\n", reader.at) + 1;
    if (text[reader.at] === "[") {
      const array = text[reader.at + 1] === "[";
      reader.at += array ? 2 : 1;
      const path = reader.key();
      reader.expect("]");
      if (array) reader.expect("]");
      let parent = data;
      for (const part of path.slice(0, -1)) parent = child(parent, part);
      const name = path[path.length - 1];
      if (array) {
        const list = Array.isArray(parent[name]) ? (parent[name] as TomlValue[]) : [];
        table = {};
        list.push(table);
        parent[name] = list;
      } else table = child(parent, name);
      section = { path, start, body: -1, end: start, keys: [] };
      sections.push(section);
    } else {
      const key = reader.key();
      reader.expect("=");
      reader.space(false);
      const valueStart = reader.at;
      assign(table, key, reader.value());
      section?.keys.push({ name: key.join("."), valueStart, valueEnd: reader.at });
    }
    reader.space(false);
    if (reader.at < text.length && text[reader.at] !== "\n") reader.fail();
    if (section) {
      section.end = Math.min(text.length, reader.at + 1);
      if (section.body < 0) section.body = section.end;
    }
  }
}

export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function inline(value: TomlValue): string {
  if (typeof value === "string") return JSON.stringify(value).replace(/\x7f/g, "\\u007f");
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (typeof value === "object") {
    const rows = Object.entries(value).map(([key, item]) => `${tomlKey(key)} = ${inline(item)}`);
    return rows.length ? `{ ${rows.join(", ")} }` : "{}";
  }
  return String(value);
}

/** One table, with its nested tables written as their own headers. */
export function writeTomlTable(path: string[], table: TomlTable): string {
  const own: string[] = [];
  const nested: string[] = [];
  for (const [key, value] of Object.entries(table)) {
    if (typeof value === "object" && !Array.isArray(value)) nested.push(writeTomlTable([...path, key], value));
    else own.push(`${tomlKey(key)} = ${inline(value)}`);
  }
  const header = `[${path.map(tomlKey).join(".")}]`;
  return [`${header}\n${own.map((row) => `${row}\n`).join("")}`, ...nested].join("\n");
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key)
      && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function tableAt(data: TomlTable, path: string[]): TomlValue | undefined {
  let value: TomlValue | undefined = data;
  for (const part of path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    value = Object.prototype.hasOwnProperty.call(value, part) ? value[part] : undefined;
  }
  return value;
}

/** Everything but the table at `path`; parents left empty by its removal do not count. */
export function without(data: TomlTable, path: string[]): TomlTable {
  const [head, ...rest] = path;
  const out: TomlTable = {};
  for (const [key, value] of Object.entries(data)) {
    if (key !== head) out[key] = value;
    // A JSON file may hold null where a table is expected.
    else if (rest.length && value && typeof value === "object" && !Array.isArray(value)) {
      const left = without(value, rest);
      if (Object.keys(left).length) out[key] = left;
    }
  }
  return out;
}

/** Sets one key of a table in place, so the comments and layout around it stay. */
export function setTomlValue(text: string, path: string[], key: string, value: string | number | boolean): string {
  const { data, sections } = readToml(text);
  const section = sections.find((item) => item.path.length === path.length && path.every((part, i) => item.path[i] === part));
  const current = tableAt(data, path);
  if (!section || !current || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("This entry is written in a form Domios does not rewrite. Edit the file by hand.");
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const found = section.keys.find((item) => item.name === key);
  const glue = text[section.body - 1] === "\n" ? "" : eol;
  const out = found
    ? text.slice(0, found.valueStart) + inline(value) + text.slice(found.valueEnd)
    : `${text.slice(0, section.body)}${glue}${tomlKey(key)} = ${inline(value)}${eol}${text.slice(section.body)}`;
  const next = readToml(out).data;
  if (!sameValue(without(next, path), without(data, path)) || !sameValue(tableAt(next, path), { ...current, [key]: value })) {
    throw new Error("This file cannot be rewritten safely. Edit it by hand.");
  }
  return out;
}

/** Replaces, adds or (with null) removes one table, refusing unless the result reads back exactly. */
export function replaceTomlTable(text: string, path: string[], table: TomlTable | null): string {
  const { data, sections } = readToml(text);
  const own = sections.filter((section) => path.every((part, i) => section.path[i] === part));
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const block = table ? writeTomlTable(path, table).replace(/\n/g, eol) : "";
  let out = "";
  let rest = "";
  let from = 0;
  own.forEach((section, i) => {
    out += text.slice(from, section.start) + (i === 0 ? block : "");
    rest += text.slice(from, section.start);
    from = section.end;
    // A removed table takes one of the blank lines around it, and no line anywhere else.
    if (!table && (!out || out.endsWith(eol + eol)) && text.startsWith(eol, from)) from += eol.length;
  });
  out += text.slice(from);
  rest += text.slice(from);
  if (!table && own.length && from >= text.length && out.endsWith(eol + eol)) out = out.slice(0, -eol.length);
  // Keys that define the entry outside its own tables would clash with the rewritten one.
  if (tableAt(readToml(rest).data, path) !== undefined) {
    throw new Error("This entry is written in a form Domios does not rewrite. Edit the file by hand.");
  }
  if (!own.length && block) {
    const gap = !out ? "" : out.endsWith(eol + eol) ? "" : out.endsWith("\n") ? eol : eol + eol;
    out += gap + block;
  }
  const next = readToml(out).data;
  if (!sameValue(without(next, path), without(data, path)) || !sameValue(tableAt(next, path), table ?? undefined)) {
    throw new Error("This file cannot be rewritten safely. Edit it by hand.");
  }
  return out;
}
