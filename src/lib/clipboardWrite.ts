export type TextClipboard = Pick<Clipboard, "writeText"> & Partial<Pick<Clipboard, "write">>;

function execCommandCopy(text: string, doc: Document): boolean {
  let handled = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.clipboardData.setData("text/plain", text);
    handled = true;
  };
  doc.addEventListener("copy", onCopy, true);
  try {
    if (doc.execCommand?.("copy") && handled) return true;
    // WebKit/Firefox skip the copy event without a DOM selection; fall back to a temporary offscreen textarea.
    if (!doc.body || typeof doc.createElement !== "function") return false;
    const previous = doc.activeElement as HTMLElement | null;
    const area = doc.createElement("textarea");
    area.value = text;
    area.readOnly = true;
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    doc.body.appendChild(area);
    try {
      area.focus({ preventScroll: true });
      area.select();
      area.setSelectionRange?.(0, text.length);
      return Boolean(doc.execCommand?.("copy") && handled);
    } finally {
      area.remove();
      previous?.focus?.({ preventScroll: true });
    }
  } catch {
    return false;
  } finally {
    doc.removeEventListener("copy", onCopy, true);
  }
}

/**
 * Write plain text to the viewing machine's clipboard.
 * Tries the async Clipboard API first and falls back to a capture-phase copy
 * event for hosts without `navigator.clipboard` (for example insecure HTTP
 * mirrors) or where async writes are rejected.
 */
export async function writeViewerClipboardText(
  text: string,
  doc: Document = document,
): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard ?? doc.defaultView?.navigator?.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand("copy") when the async API rejects.
    }
  }
  return execCommandCopy(text, doc);
}

const EMPTY_SELECTION = Symbol("empty-clipboard-selection");

export interface AsyncClipboardWriteOptions {
  clipboard?: TextClipboard;
  doc?: Document;
}

/**
 * Write text produced asynchronously (for example from a remote browser page)
 * without losing transient user activation in WebKit / WebView2: starts a
 * Promise-backed ClipboardItem write synchronously before awaiting `loadText`,
 * then falls back to `writeViewerClipboardText` if needed.
 */
export async function writeAsyncViewerClipboardText(
  loadText: () => Promise<string>,
  options: AsyncClipboardWriteOptions = {},
): Promise<boolean> {
  const doc = options.doc ?? document;
  const textPromise = loadText();
  if (options.clipboard) {
    const text = await textPromise;
    if (!text) return false;
    await options.clipboard.writeText(text);
    return true;
  }

  const navClipboard = globalThis.navigator?.clipboard ?? doc.defaultView?.navigator?.clipboard;
  let pendingWrite: Promise<void> | null = null;
  if (navClipboard?.write && typeof ClipboardItem === "function" && typeof Blob === "function") {
    const blobPromise = textPromise.then((text) => {
      if (!text) throw EMPTY_SELECTION;
      return new Blob([text], { type: "text/plain" });
    });
    blobPromise.catch(() => undefined);
    try {
      pendingWrite = navClipboard.write([new ClipboardItem({ "text/plain": blobPromise })]);
      pendingWrite.catch(() => undefined);
    } catch {
      pendingWrite = null;
    }
  }

  let text: string;
  try {
    text = await textPromise;
  } catch (error) {
    await pendingWrite?.catch(() => undefined);
    throw error;
  }
  if (!text) {
    await pendingWrite?.catch(() => undefined);
    return false;
  }
  if (pendingWrite) {
    try {
      await pendingWrite;
      return true;
    } catch {
      // Fall back to direct writeText / execCommand below.
    }
  }
  if (await writeViewerClipboardText(text, doc)) return true;
  throw new Error("Clipboard is unavailable");
}
