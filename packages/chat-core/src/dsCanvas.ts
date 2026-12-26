import { isDsAbsolutePath } from "./dsBlocks.schema";
import { msg } from "./i18n";

const DS_CANVAS_BODY_LIMIT = 200_000;
export const DS_CANVAS_ITEM_LIMIT = 64;
export const DS_CANVAS_REGION_LIMIT = 32;
const DS_CANVAS_FILE_LIMIT = 32;
const DS_CANVAS_VIEW_LIMIT = 16;
const POSITION_LIMIT = 1_000_000;
const SIZE_LIMIT = 100_000;
const VIEW_NAME_BYTES = 80;
const REGION_NAME_BYTES = 80;
const AUTHOR_LABEL_BYTES = 128;
const COLOR_BYTES = 64;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// Native JSON readers refuse unpaired surrogates; refusing them here keeps both guards identical.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const DS_CANVAS_ITEM_KINDS = ["image", "html", "page", "document", "note", "audio", "video", "model3d", "compare"] as const;
export type DsCanvasItemKind = typeof DS_CANVAS_ITEM_KINDS[number];
type DsCanvasFileKind = Extract<DsCanvasItemKind, "image" | "page" | "document">;

export interface DsCanvasAuthor {
  tab_id?: string;
  label: string;
}

interface DsCanvasLayout {
  sources: { label: string; line: number; text: string }[];
  frame?: { x: number; y: number; w: number; h: number };
  default_gap: number;
  distribute_equal: boolean;
  overridden: boolean;
}

export interface DsCanvasRegion {
  id: string;
  name: string;
  owner_tab_id?: string;
  owner_label?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string;
  layout?: DsCanvasLayout;
}

interface DsCanvasItemFrame {
  id: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  title?: string;
  region?: string;
  author?: DsCanvasAuthor;
  baseline?: number;
}
export type DsCanvasItem =
  | DsCanvasItemFrame & { kind: DsCanvasFileKind; src: string }
  | DsCanvasItemFrame & { kind: "audio"; src: string; label?: string; meta?: string; pick?: string }
  | DsCanvasItemFrame & { kind: "video"; src: string; poster?: string; label?: string; meta?: string; pick?: string }
  | DsCanvasItemFrame & { kind: "model3d"; src: string; poster?: string; clip?: string; label?: string; meta?: string; pick?: string }
  | DsCanvasItemFrame & { kind: "compare"; before: string; after: string; label?: string; meta?: string; pick?: string }
  | DsCanvasItemFrame & { kind: "html"; html: string }
  | DsCanvasItemFrame & { kind: "note"; markdown: string };
export interface DsCanvasView { name: string; x: number; y: number; w: number; h: number }
export interface DsCanvas {
  title?: string;
  revision: number;
  regions: DsCanvasRegion[];
  items: DsCanvasItem[];
  views: DsCanvasView[];
  layout?: DsCanvasLayout;
}
export type DsCanvasParseErrorKind = "old_format" | "malformed" | "invalid";
export type DsCanvasParse =
  | { ok: true; canvas: DsCanvas }
  | { ok: false; kind: DsCanvasParseErrorKind; reason: string };

/** One owner edit of a canvas board. `frame` sets x, y, w or h, and `null` returns that field to the flow layout. */
export type DsCanvasEdit =
  | { kind: "frame"; id: string; frame: Partial<Record<"x" | "y" | "w" | "h", number | null>> }
  | { kind: "text"; id: string; markdown: string }
  | { kind: "delete"; id: string }
  | { kind: "insert"; index: number; item: Record<string, unknown> };

const CONTENT_FIELD: Record<DsCanvasItemKind, "src" | "html" | "markdown" | "compare"> = {
  image: "src", page: "src", document: "src", audio: "src", video: "src", model3d: "src", compare: "compare", html: "html", note: "markdown",
};
const EXTRA_FIELDS: Partial<Record<DsCanvasItemKind, readonly string[]>> = {
  audio: ["label", "meta", "pick"],
  video: ["poster", "label", "meta", "pick"],
  model3d: ["poster", "clip", "label", "meta", "pick"],
  compare: ["before", "after", "label", "meta", "pick"],
};
const FRAME_FIELDS = ["id", "kind", "x", "y", "w", "h", "title", "region", "author"];
const bytes = (value: string) => new TextEncoder().encode(value).length;
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isKind = (value: unknown): value is DsCanvasItemKind => typeof value === "string" && (DS_CANVAS_ITEM_KINDS as readonly string[]).includes(value);
const position = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= POSITION_LIMIT;
const extent = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= SIZE_LIMIT;
const unknownField = (record: Record<string, unknown>, allowed: readonly string[]) => Object.keys(record).find((key) => !allowed.includes(key));

class CanvasError extends Error {}
function fail(reason: string): never { throw new CanvasError(reason); }

function optionalCanvasText(value: Record<string, unknown>, field: string, label: string): string | undefined {
  if (value[field] === undefined) return undefined;
  if (typeof value[field] !== "string" || !value[field].trim()) fail(`${label} has an invalid ${field}.`);
  return value[field] as string;
}

function optionalCanvasPath(value: Record<string, unknown>, field: string, label: string): string | undefined {
  if (value[field] === undefined) return undefined;
  if (typeof value[field] !== "string" || !isDsAbsolutePath(value[field])) fail(`${label} needs an absolute file path in "${field}".`);
  return value[field] as string;
}

function readAuthor(value: unknown, label: string): DsCanvasAuthor | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail(`${label} has an invalid author.`);
  const extra = unknownField(value, ["tab_id", "label"]);
  if (extra !== undefined) fail(`${label} author has an unknown field "${extra}".`);
  if (typeof value.label !== "string" || !value.label.trim() || bytes(value.label) > AUTHOR_LABEL_BYTES) {
    fail(`${label} author needs a label of at most ${AUTHOR_LABEL_BYTES} bytes.`);
  }
  if (value.tab_id !== undefined && (typeof value.tab_id !== "string" || !value.tab_id.trim() || bytes(value.tab_id) > AUTHOR_LABEL_BYTES)) {
    fail(`${label} author has an invalid tab_id.`);
  }
  return {
    ...(typeof value.tab_id === "string" ? { tab_id: value.tab_id } : {}),
    label: value.label,
  };
}

function readLayout(value: unknown): DsCanvasLayout | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || unknownField(value, ["sources", "frame", "default_gap", "distribute_equal", "overridden"]) !== undefined) fail("Invalid layout.");
  if (!Array.isArray(value.sources) || value.sources.length === 0 || value.sources.length > 64 || !value.sources.every((s: unknown) => isRecord(s) && unknownField(s, ["label", "line", "text"]) === undefined && typeof s.label === "string" && bytes(s.label) > 0 && bytes(s.label) <= 1024 && typeof s.line === "number" && Number.isSafeInteger(s.line) && s.line > 0 && typeof s.text === "string" && bytes(s.text) <= 8192)) fail("Invalid layout sources.");
  if (typeof value.default_gap !== "number" || !Number.isFinite(value.default_gap) || value.default_gap < 0 || value.default_gap > 100_000 || !Number.isInteger(value.default_gap * 1024) || typeof value.distribute_equal !== "boolean" || typeof value.overridden !== "boolean") fail("Invalid layout settings.");
  const frame = value.frame;
  if (frame !== undefined && (!isRecord(frame) || unknownField(frame, ["x", "y", "w", "h"]) !== undefined || !position(frame.x) || !position(frame.y) || !extent(frame.w) || !extent(frame.h) || ![frame.x, frame.y, frame.w, frame.h].every((n) => typeof n === "number" && Number.isInteger(n * 1024)))) fail("Invalid layout frame.");
  return value as unknown as DsCanvasLayout;
}

function readRegion(value: unknown, index: number, ids: Set<string>): DsCanvasRegion {
  // i18n-ignore: agent-authored canvas file error
  const label = `Region ${index + 1}`;
  if (!isRecord(value)) fail(`${label} is not an object.`);
  const extra = unknownField(value, ["id", "name", "owner_tab_id", "owner_label", "x", "y", "w", "h", "color", "layout"]);
  if (extra !== undefined) fail(`${label} has an unknown field "${extra}".`);
  if (typeof value.id !== "string" || !IDENTIFIER_PATTERN.test(value.id)) {
    fail(`${label} has an id that is not 1 to 64 letters, digits, "_" or "-".`);
  }
  if (ids.has(value.id)) fail(`${label} repeats the id "${value.id}".`);
  ids.add(value.id);
  if (typeof value.name !== "string" || !value.name.trim() || bytes(value.name) > REGION_NAME_BYTES) {
    fail(`${label} needs a name of at most ${REGION_NAME_BYTES} bytes.`);
  }
  if (!position(value.x) || !position(value.y) || !extent(value.w) || !extent(value.h)) {
    fail(`${label} needs x, y and positive w and h.`);
  }
  const ownerTabId = optionalCanvasText(value, "owner_tab_id", label);
  const ownerLabel = optionalCanvasText(value, "owner_label", label);
  const color = optionalCanvasText(value, "color", label);
  if (ownerTabId !== undefined && bytes(ownerTabId) > AUTHOR_LABEL_BYTES) fail(`${label} has an invalid owner_tab_id.`);
  if (ownerLabel !== undefined && bytes(ownerLabel) > AUTHOR_LABEL_BYTES) fail(`${label} has an invalid owner_label.`);
  if (color !== undefined && bytes(color) > COLOR_BYTES) fail(`${label} has an invalid color.`);
  return {
    id: value.id,
    name: value.name,
    ...(ownerTabId !== undefined ? { owner_tab_id: ownerTabId } : {}),
    ...(ownerLabel !== undefined ? { owner_label: ownerLabel } : {}),
    x: value.x as number,
    y: value.y as number,
    w: value.w as number,
    h: value.h as number,
    ...(color !== undefined ? { color } : {}),
    ...(value.layout !== undefined ? { layout: readLayout(value.layout) } : {}),
  };
}

function readItem(value: unknown, index: number, ids: Set<string>): DsCanvasItem {
  // i18n-ignore: agent-authored canvas file error
  const label = `Item ${index + 1}`;
  if (!isRecord(value)) fail(`${label} is not an object.`);
  if (!isKind(value.kind)) fail(`${label} needs a kind: ${DS_CANVAS_ITEM_KINDS.join(", ")}.`);
  const kind = value.kind;
  const content = CONTENT_FIELD[kind];
  const allowed = content === "compare" ? [...FRAME_FIELDS, ...(EXTRA_FIELDS.compare ?? [])] : [...FRAME_FIELDS, content, ...(EXTRA_FIELDS[kind] ?? []), ...(["note", "html"].includes(kind) ? ["baseline"] : [])];
  const extra = unknownField(value, allowed);
  if (extra !== undefined) fail(`${label} has an unknown field "${extra}".`);
  if (value.id !== undefined && (typeof value.id !== "string" || !IDENTIFIER_PATTERN.test(value.id))) fail(`${label} has an id that is not 1 to 64 letters, digits, "_" or "-".`);
  const id = typeof value.id === "string" ? value.id : `item-${index + 1}`;
  if (ids.has(id)) fail(`${label} repeats the id "${id}".`);
  ids.add(id);
  for (const field of ["x", "y"] as const) if (value[field] !== undefined && !position(value[field])) fail(`${label} has an invalid ${field}.`);
  for (const field of ["w", "h"] as const) if (value[field] !== undefined && !extent(value[field])) fail(`${label} has an invalid ${field}; sizes are positive numbers.`);
  if (value.title !== undefined && typeof value.title !== "string") fail(`${label} has a title that is not text.`);
  if (value.region !== undefined && (typeof value.region !== "string" || !IDENTIFIER_PATTERN.test(value.region))) fail(`${label} has an invalid region id.`);
  const effectiveHeight = typeof value.h === "number" ? value.h : kind === "note" ? 180 : 360;
  if (value.baseline !== undefined && (typeof value.baseline !== "number" || !Number.isFinite(value.baseline) || value.baseline < 0 || value.baseline > effectiveHeight || !Number.isInteger(value.baseline * 1024))) fail(`${label} has an invalid baseline.`);
  const author = readAuthor(value.author, label);
  const frame: DsCanvasItemFrame = { id };
  if (typeof value.baseline === "number") frame.baseline = value.baseline;
  for (const field of ["x", "y", "w", "h"] as const) if (value[field] !== undefined) frame[field] = value[field] as number;
  if (value.title !== undefined) frame.title = value.title as string;
  if (typeof value.region === "string") frame.region = value.region;
  if (author !== undefined) frame.author = author;
  if (kind === "compare") {
    if (typeof value.before !== "string" || !isDsAbsolutePath(value.before)) fail(`${label} needs an absolute file path in "before".`);
    if (typeof value.after !== "string" || !isDsAbsolutePath(value.after)) fail(`${label} needs an absolute file path in "after".`);
    const itemLabel = optionalCanvasText(value, "label", label);
    const meta = optionalCanvasText(value, "meta", label);
    const pick = optionalCanvasText(value, "pick", label);
    return { ...frame, kind, before: value.before, after: value.after, ...(itemLabel ? { label: itemLabel } : {}), ...(meta ? { meta } : {}), ...(pick ? { pick } : {}) };
  }
  const body = value[content];
  if (typeof body !== "string") fail(`${label} (${kind}) needs "${content}" text.`);
  if (content === "src" && !isDsAbsolutePath(body)) fail(`${label} needs an absolute file path in "src".`);
  if (kind === "html") return { ...frame, kind, html: body };
  if (kind === "note") return { ...frame, kind, markdown: body };
  if (kind === "audio" || kind === "video" || kind === "model3d") {
    const itemLabel = optionalCanvasText(value, "label", label);
    const meta = optionalCanvasText(value, "meta", label);
    const pick = optionalCanvasText(value, "pick", label);
    const common = { ...(itemLabel ? { label: itemLabel } : {}), ...(meta ? { meta } : {}), ...(pick ? { pick } : {}) };
    if (kind === "audio") return { ...frame, kind, src: body, ...common };
    const poster = optionalCanvasPath(value, "poster", label);
    if (kind === "video") return { ...frame, kind, src: body, ...(poster ? { poster } : {}), ...common };
    const clip = optionalCanvasText(value, "clip", label);
    return { ...frame, kind, src: body, ...(poster ? { poster } : {}), ...(clip ? { clip } : {}), ...common };
  }
  return { ...frame, kind, src: body };
}

function readView(value: unknown, index: number, names: Set<string>): DsCanvasView {
  // i18n-ignore: agent-authored canvas file error
  const label = `View ${index + 1}`;
  if (!isRecord(value)) fail(`${label} is not an object.`);
  const extra = unknownField(value, ["name", "x", "y", "w", "h"]);
  if (extra !== undefined) fail(`${label} has an unknown field "${extra}".`);
  if (typeof value.name !== "string" || !value.name || bytes(value.name) > VIEW_NAME_BYTES) fail(`${label} needs a name of at most ${VIEW_NAME_BYTES} bytes.`);
  if (names.has(value.name)) fail(`${label} repeats the name "${value.name}".`);
  names.add(value.name);
  if (!position(value.x) || !position(value.y) || !extent(value.w) || !extent(value.h)) fail(`${label} needs x, y and positive w and h.`);
  return { name: value.name, x: value.x as number, y: value.y as number, w: value.w as number, h: value.h as number };
}

function readJson(text: string): { ok: true; document: unknown } | { ok: false; kind: "malformed"; reason: string } {
  if (bytes(text) > DS_CANVAS_BODY_LIMIT) return { ok: false, kind: "malformed", reason: `The canvas is larger than ${DS_CANVAS_BODY_LIMIT} bytes.` };
  try {
    return { ok: true, document: JSON.parse(text, (key, value: unknown) => {
      if (LONE_SURROGATE.test(key) || typeof value === "string" && LONE_SURROGATE.test(value)) throw new SyntaxError("Text contains an unpaired surrogate escape");
      return value;
    }) };
  } catch (error) { return { ok: false, kind: "malformed", reason: `The JSON is invalid: ${error instanceof Error ? error.message : String(error)}` }; }
}

/** A canvas file is named `NAME.canvas.json`; a bare `.canvas` belongs to another format. */
export const isDsCanvasFilePath = (path: string) => /[^\\/]\.canvas\.json$/i.test(path);

/** The header that opens every v2 canvas file; legacy v1 files are refused with no fallback. */
export const DS_CANVAS_FILE_FORMAT = "domios.canvas/2";
/** Calm refusal text shown for old (`domios.canvas/1`), unknown-version, or malformed board files. */
export const DS_CANVAS_OLD_FORMAT_MESSAGE = msg("This board uses an old format and cannot be shown.");
const FILE_FORMAT = /^domios\.canvas\/(\d+)(?:\.\d+)?$/;

/** Reads a `.canvas.json` file: `"format": "domios.canvas/2"` first, then its board fields. */
export function parseDsCanvasFile(text: string): DsCanvasParse {
  const json = readJson(text);
  if (!json.ok) return json;
  const document = json.document;
  if (!isRecord(document) || Object.keys(document)[0] !== "format" || typeof document.format !== "string") {
    return { ok: false, kind: "old_format", reason: `A canvas file starts with "format": "${DS_CANVAS_FILE_FORMAT}" as its first field.` };
  }
  const major = FILE_FORMAT.exec(document.format)?.[1];
  if (major !== "2") {
    return { ok: false, kind: "old_format", reason: `This canvas file uses the format "${document.format}", which this version cannot read.` };
  }
  const body: Record<string, unknown> = { ...document };
  delete body.format;
  return readCanvas(body);
}

function readCanvas(document: unknown): DsCanvasParse {
  try {
    if (!isRecord(document)) fail("The canvas must be a JSON object.");
    const extra = unknownField(document, ["title", "revision", "regions", "items", "views", "layout"]);
    if (extra !== undefined) fail(`The canvas has an unknown field "${extra}".`);
    if (document.title !== undefined && typeof document.title !== "string") fail("The canvas title is not text.");
    let revision = 0;
    if (document.revision !== undefined) {
      if (typeof document.revision !== "number" || !Number.isSafeInteger(document.revision) || document.revision < 0) {
        fail("The canvas revision must be a non-negative integer.");
      }
      revision = document.revision;
    }
    if (document.regions !== undefined && (!Array.isArray(document.regions) || document.regions.length > DS_CANVAS_REGION_LIMIT)) {
      fail(`Regions must be a list of at most ${DS_CANVAS_REGION_LIMIT}.`);
    }
    if (!Array.isArray(document.items) || document.items.length > DS_CANVAS_ITEM_LIMIT) {
      fail(`The canvas may contain at most ${DS_CANVAS_ITEM_LIMIT} items.`);
    }
    if (document.views !== undefined && (!Array.isArray(document.views) || document.views.length > DS_CANVAS_VIEW_LIMIT)) {
      fail(`Views must be a list of at most ${DS_CANVAS_VIEW_LIMIT}.`);
    }
    const regionIds = new Set<string>();
    const regions = ((document.regions ?? []) as unknown[]).map((region, index) => readRegion(region, index, regionIds));
    const ids = new Set<string>();
    const items = document.items.map((item, index) => readItem(item, index, ids));
    if (items.filter((item) => CONTENT_FIELD[item.kind] === "src" || CONTENT_FIELD[item.kind] === "compare").length > DS_CANVAS_FILE_LIMIT) {
      fail(`The canvas may show at most ${DS_CANVAS_FILE_LIMIT} files.`);
    }
    const names = new Set<string>();
    const views = ((document.views ?? []) as unknown[]).map((view, index) => readView(view, index, names));
    return {
      ok: true,
      canvas: {
        ...(document.title !== undefined ? { title: document.title as string } : {}),
        revision,
        regions,
        items,
        views,
        ...(document.layout !== undefined ? { layout: readLayout(document.layout) } : {}),
      },
    };
  } catch (error) {
    if (error instanceof CanvasError) return { ok: false, kind: "invalid", reason: error.message };
    throw error;
  }
}

/** A note id the canvas does not use yet. */
export function nextDsCanvasNoteId(canvas: DsCanvas): string {
  const used = new Set(canvas.items.map((item) => item.id));
  let index = 1;
  while (used.has(`note-${index}`)) index++;
  return `note-${index}`;
}

const sameCanvasItem = (a: DsCanvasItem, b: DsCanvasItem) => JSON.stringify(a) === JSON.stringify(b);

/** Keeps unchanged item references across reloads and live updates so untouched items never remount. */
export function reconcileDsCanvas(previous: DsCanvas | null, next: DsCanvas): DsCanvas {
  if (!previous) return next;
  const byId = new Map(previous.items.map((item) => [item.id, item]));
  const items = next.items.map((item) => {
    const prior = byId.get(item.id);
    return prior && sameCanvasItem(prior, item) ? prior : item;
  });
  const views = JSON.stringify(previous.views) === JSON.stringify(next.views) ? previous.views : next.views;
  const regions = JSON.stringify(previous.regions) === JSON.stringify(next.regions) ? previous.regions : next.regions;
  const unchanged =
    previous.title === next.title &&
    JSON.stringify(previous.layout) === JSON.stringify(next.layout) &&
    previous.revision === next.revision &&
    regions === previous.regions &&
    views === previous.views &&
    items.length === previous.items.length &&
    items.every((item, index) => item === previous.items[index]);
  return unchanged ? previous : { ...(next.title !== undefined ? { title: next.title } : {}), revision: next.revision, regions, items, views, ...(next.layout !== undefined ? { layout: next.layout } : {}) };
}
