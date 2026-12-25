import { authoredCause } from "../../lib/describeError";
import { attachmentKindForPath } from "@codeterm/chat-core";

export interface DroppedFileEntry {
  isFile?: boolean;
  file?: (onSuccess: (file: File) => void, onError?: (error: unknown) => void) => void;
}

export interface FileTransferItem {
  kind: string;
  type: string;
  getAsFile(): File | null;
  webkitGetAsEntry?: () => DroppedFileEntry | null;
}

export interface FileTransfer {
  files?: ArrayLike<File>;
  items?: ArrayLike<FileTransferItem>;
  types?: readonly string[];
}

export interface PendingDropEntry {
  entry: DroppedFileEntry;
  type: string;
}

const IMAGE_UTI_EXTENSIONS = new Map([
  ["public.jpeg", "jpg"], ["public.png", "png"], ["public.heic", "heic"],
  ["public.heif", "heif"], ["com.compuserve.gif", "gif"], ["public.tiff", "tiff"],
  ["public.image", ""],
]);

export function advertisesImage(type: string): boolean {
  const mime = type.toLowerCase();
  return mime.startsWith("image/") || IMAGE_UTI_EXTENSIONS.has(mime);
}

export function isFileTransfer(data: FileTransfer): boolean {
  return !!data.files?.length || Array.from(data.items ?? []).some(item => item.kind === "file" || advertisesImage(item.type))
    || Array.from(data.types ?? []).some(type => /^(files|public\.file-url)$/i.test(type) || advertisesImage(type));
}

export function acceptsFileDropPreview(data: FileTransfer): boolean {
  return !data.types?.length || Array.from(data.types).includes("text/uri-list");
}

function droppedFile(item: FileTransferItem): File | null {
  if (item.kind !== "file" && !advertisesImage(item.type)) return null;
  try {
    return item.getAsFile();
  } catch {
    return null;
  }
}

function droppedEntry(item: FileTransferItem): DroppedFileEntry | null {
  if (item.kind !== "file" && !advertisesImage(item.type)) return null;
  try {
    const entry = item.webkitGetAsEntry?.() ?? null;
    return entry?.isFile && typeof entry.file === "function" ? entry : null;
  } catch {
    return null;
  }
}

// files and items describe the same payload; getAsFile() mints a new File per call, so mixing them duplicates pastes.
export function extractTransferFiles(data: FileTransfer): File[] {
  const listed = Array.from(data.files ?? []);
  if (listed.length && listed.some(file => file.size > 0)) return listed;
  const fromItems = Array.from(data.items ?? [], droppedFile).filter((file): file is File => file !== null);
  if (listed.length) return fromItems.some(file => file.size > 0) ? fromItems : listed;
  return fromItems;
}

const PLAIN_TEXT_UTI = /^public\.(?:utf8-)?plain-text$/i;

export function clipboardFileName(file: File, transferTypes: readonly string[] = []): string {
  const type = file.type.toLowerCase().split(";")[0];
  const textUti = PLAIN_TEXT_UTI.test(type) || transferTypes.some(value => PLAIN_TEXT_UTI.test(value));
  const name = file.name;
  if (PLAIN_TEXT_UTI.test(name?.replace(/\.txt$/i, "") ?? "")
    // i18n-ignore: stored attachment filename sent to agent
    || (textUti && /^(?:blob|file|text)(?:\.txt)?$/i.test(name))) return "Pasted text.txt";
  if (name?.trim()) return name;
  // i18n-ignore: stored attachment filename sent to agent
  return textUti || type === "text/plain" ? "Pasted text.txt" : "file.bin";
}

function isReadableDropFile(file: File, imageTypes: readonly string[]): boolean {
  return file.size > 0 || (attachmentKindForPath(file.name) !== "image" && !advertisesImage(file.type) && !imageTypes.length);
}

function normalizeDropFile(file: File, fallbackType: string | undefined): File {
  const name = imageUploadName(file.name, advertisesImage(file.type) ? file.type : fallbackType ?? file.type);
  return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified });
}

export function fileNeedsImageType(file: File, imageTypes: readonly string[]): boolean {
  const opaqueOrImage = advertisesImage(file.type)
    || ((!file.type || file.type === "application/octet-stream") && imageTypes.length > 0);
  return opaqueOrImage && attachmentKindForPath(file.name) !== "image";
}

export function planFileDrop(data: FileTransfer) {
  const imageTypes = [
    ...Array.from(data.items ?? [], item => item.type),
    ...Array.from(data.types ?? []),
  ].filter(advertisesImage);
  const listed = Array.from(data.files ?? []);
  const pendingEntries: PendingDropEntry[] = [];
  let rawFiles: File[];
  if (listed.length && listed.some(file => file.size > 0)) {
    rawFiles = listed;
  } else {
    rawFiles = [];
    for (const item of Array.from(data.items ?? [])) {
      const file = droppedFile(item);
      if (file && isReadableDropFile(file, imageTypes)) {
        rawFiles.push(file);
        continue;
      }
      // WebKit clears DataTransferItemList once the drop handler returns; capture FileSystemFileEntry synchronously.
      const entry = droppedEntry(item);
      if (entry) pendingEntries.push({ entry, type: item.type });
      else if (file) rawFiles.push(file);
    }
    if (!rawFiles.length && !pendingEntries.length && listed.length) rawFiles = listed;
  }
  const fallbackType = rawFiles.length === 1 ? imageTypes.find(type => imageUploadName("", type) !== "") : undefined;
  const files = rawFiles.map(file => normalizeDropFile(file, fallbackType))
    .filter(file => isReadableDropFile(file, imageTypes));
  const needsImageType = files.length === 1 && fileNeedsImageType(files[0], imageTypes);
  const offeredCount = offeredFileCount(data);
  const unreadable = files.length === 0 && pendingEntries.length === 0
    && (isFileTransfer(data) || Array.from(data.types ?? []).includes("text/uri-list"));
  const error = pendingEntries.length > 0 ? null
    : unreadable ? unreadableFileDrop()
    : files.length && files.length < offeredCount ? partlyUnreadableDrop() : null;
  return { preventNavigation: true, files, pendingEntries, imageTypes, offeredCount, needsImageType, error };
}

export async function resolveDroppedEntries(
  entries: readonly PendingDropEntry[],
  imageTypes: readonly string[],
  timeoutMs = 5_000,
): Promise<File[]> {
  const resolved = await Promise.all(entries.map(({ entry, type }) => new Promise<File | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const done = (file: File | null) => { clearTimeout(timer); resolve(file); };
    try {
      entry.file?.(file => done(file), () => done(null));
    } catch {
      done(null);
    }
  }).then(file => {
    if (!file) return null;
    const hint = advertisesImage(type) && imageUploadName("", type) !== "" ? type
      : imageTypes.find(candidate => imageUploadName("", candidate) !== "");
    const named = normalizeDropFile(file, hint);
    return isReadableDropFile(named, imageTypes) ? named : null;
  })));
  return resolved.filter((file): file is File => file !== null);
}

function offeredFileCount(data: FileTransfer): number {
  return data.files?.length || Array.from(data.items ?? []).filter(item => item.kind === "file" || advertisesImage(item.type)).length;
}

export function partlyUnreadableDrop(): string {
  return authoredCause("Some dropped files could not be read. Tap + to attach them instead.");
}

/** A paste that offers a file but yields no bytes must say so instead of doing nothing. */
export function unreadablePaste(data: FileTransfer): string | null {
  const offered = Array.from(data.items ?? []).some(item => item.kind === "file");
  return offered && !extractTransferFiles(data).length
    ? authoredCause("The pasted file could not be read. Tap + to attach it instead.") : null;
}

export function unreadableFileDrop(): string {
  return authoredCause("This drop didn't include a readable file. Tap + to attach it instead.");
}

export async function identifyOpaqueImage(file: File): Promise<File | null> {
  const bytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const ascii = String.fromCharCode(...bytes);
  let type: string | undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = "image/jpeg";
  else if (ascii.startsWith("\x89PNG\r\n\x1a\n")) type = "image/png";
  else if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) type = "image/gif";
  else if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") type = "image/webp";
  else if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)) type = "image/tiff";
  else if (bytes[0] === 0x42 && bytes[1] === 0x4d) type = "image/bmp";
  else if (ascii.slice(4, 8) === "ftyp") {
    const brand = ascii.slice(8, 12);
    if (["heic", "heix", "hevc", "hevx"].includes(brand)) type = "image/heic";
    else if (["mif1", "msf1", "heis", "heim", "hevm", "hevs", "miaf"].includes(brand)) type = "image/heif";
    else if (["avif", "avis"].includes(brand)) type = "image/avif";
  }
  return type ? new File([file], imageUploadName(file.name, type), { type, lastModified: file.lastModified }) : null;
}

export function imageUploadName(name: string, mime: string): string {
  const type = mime.toLowerCase().split(";")[0];
  const extension = IMAGE_UTI_EXTENSIONS.get(type);
  const suffix = extension ?? (type.startsWith("image/") ? type.slice(6).replace("jpeg", "jpg").replace("svg+xml", "svg") : "");
  if (!suffix || !/^[a-z0-9]+$/.test(suffix)) return name;
  return /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(name)
    ? name : `${name.replace(/\.[a-z0-9]+$/i, "") || "image"}.${suffix}`;
}
