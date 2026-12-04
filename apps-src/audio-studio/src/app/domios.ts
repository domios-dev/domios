export interface DomiosTheme {
  mode: 'light' | 'dark';
  vars?: Record<string, string>;
}

export interface OpenProjectPayload {
  project: string;
  target?: string;
}

export interface DomiosDragEvent {
  phase: 'enter' | 'over' | 'leave';
  x?: number;
  y?: number;
  count?: number;
  kinds?: string[];
}

export interface DomiosHostInboxFile {
  path: string;
  name: string;
  size?: number;
  mime?: string;
  error?: string;
  message?: string;
}

export interface DomiosHtml5File {
  file?: File;
  name: string;
  size?: number;
  mime?: string;
  error?: string;
  message?: string;
}

export interface DomiosFilesEvent {
  ok?: boolean;
  source: 'host-inbox' | 'html5';
  dropId?: string;
  files?: Array<DomiosHostInboxFile | DomiosHtml5File>;
  error?: string;
  message?: string;
  totalBytes?: number;
  maxBytes?: number;
}

export interface DomiosFilesProgressEvent {
  dropId?: string;
  phase?: string;
  fileIndex?: number;
  fileCount?: number;
  fileName?: string;
  bytesCopied?: number;
  totalBytes?: number;
  fileBytesCopied?: number;
  fileTotalBytes?: number;
}

export interface DomiosRevealResult {
  ok: boolean;
  error?: string;
  message?: string;
}

export interface DomiosBridge {
  theme?: DomiosTheme;
  openHandles?: string[];
  isRemoteMesh?: boolean;
  isEmbed?: boolean;
  onTheme?: (fn: (theme: DomiosTheme) => void) => (() => void) | void;
  onHandle?: (
    name: string,
    fn: (payload: unknown, meta?: { handle?: string; senderTabId?: string; senderTabTitle?: string }) => void,
  ) => (() => void) | void;
  onMessage?: (fn: (payload: unknown, meta?: Record<string, unknown>) => void) => (() => void) | void;
  onDrag?: (fn: (event: DomiosDragEvent) => void) => (() => void) | void;
  onFiles?: (fn: (event: DomiosFilesEvent) => void) => (() => void) | void;
  onFilesProgress?: (fn: (event: DomiosFilesProgressEvent) => void) => (() => void) | void;
  revealPath?: (path: string) => Promise<DomiosRevealResult> | DomiosRevealResult;
  setState?: (state: Record<string, unknown>) => void;
  action?: (name: string, payload: unknown) => void;
  sendToAgent?: (text: string) => void;
  openApp?: (
    slug: string,
    opts?: { handle?: string; object?: string; payload?: unknown; query?: Record<string, string> },
  ) => Promise<unknown> | void;
  ready?: () => void;
}

declare global {
  interface Window {
    domios?: DomiosBridge;
  }
}

export function notifyDomiosReady(): void {
  try {
    window.domios?.ready?.();
  } catch {
    // Bridge unavailable outside Domios host.
  }
}

export function subscribeOpenProject(cb: (payload: OpenProjectPayload) => void): () => void {
  const onHandle = window.domios?.onHandle;
  if (typeof onHandle !== 'function') {
    return () => {};
  }
  const unsub = onHandle('open_project', (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.project !== 'string' || !obj.project.trim()) return;
    cb({
      project: obj.project.trim(),
      target: typeof obj.target === 'string' && obj.target.trim() ? obj.target.trim() : undefined,
    });
  });
  return typeof unsub === 'function' ? unsub : () => {};
}

export function readInitialOpenParams(search: string = window.location.search): OpenProjectPayload | null {
  try {
    const params = new URLSearchParams(search);
    const project = params.get('project')?.trim();
    const target = params.get('target')?.trim() || undefined;
    if (!project) return null;
    return { project, target };
  } catch {
    return null;
  }
}

export function hasDomiosOpenApp(): boolean {
  return typeof window.domios?.openApp === 'function';
}

export function hasOpenProjectHandle(): boolean {
  return typeof window.domios?.onHandle === 'function';
}

export async function openLinkedApp(slug: string, payload?: OpenProjectPayload): Promise<boolean> {
  const openApp = window.domios?.openApp;
  if (typeof openApp !== 'function') {
    return false;
  }
  await openApp(slug, payload ? { handle: 'open_project', payload } : undefined);
  return true;
}

export function publishDomiosState(state: Record<string, unknown>): void {
  try {
    window.domios?.setState?.(state);
  } catch {
    // Ignore when bridge unavailable.
  }
}

export function hasDomiosOnDrag(): boolean {
  return typeof window.domios?.onDrag === 'function';
}

export function hasDomiosOnFiles(): boolean {
  return typeof window.domios?.onFiles === 'function';
}

export function hasDomiosOnFilesProgress(): boolean {
  return typeof window.domios?.onFilesProgress === 'function';
}

export function canRevealPath(): boolean {
  return typeof window.domios?.revealPath === 'function' && window.domios?.isRemoteMesh !== true;
}

export function subscribeDomiosDrag(cb: (event: DomiosDragEvent) => void): () => void {
  const onDrag = window.domios?.onDrag;
  if (typeof onDrag !== 'function') {
    return () => {};
  }
  const unsub = onDrag((raw) => {
    if (!raw || typeof raw !== 'object') return;
    cb(raw);
  });
  return typeof unsub === 'function' ? unsub : () => {};
}

export function subscribeDomiosFiles(cb: (event: DomiosFilesEvent) => void): () => void {
  const onFiles = window.domios?.onFiles;
  if (typeof onFiles !== 'function') {
    return () => {};
  }
  const unsub = onFiles((raw) => {
    if (!raw || typeof raw !== 'object') return;
    cb(raw);
  });
  return typeof unsub === 'function' ? unsub : () => {};
}

export function subscribeDomiosFilesProgress(cb: (event: DomiosFilesProgressEvent) => void): () => void {
  const onProgress = window.domios?.onFilesProgress;
  if (typeof onProgress !== 'function') {
    return () => {};
  }
  const unsub = onProgress((raw) => {
    if (!raw || typeof raw !== 'object') return;
    cb(raw);
  });
  return typeof unsub === 'function' ? unsub : () => {};
}

export async function revealPathInFolder(filePath: string): Promise<DomiosRevealResult> {
  const reveal = window.domios?.revealPath;
  if (typeof reveal !== 'function') {
    return { ok: false, error: 'reveal_unavailable' };
  }
  if (window.domios?.isRemoteMesh === true) {
    return { ok: false, error: 'reveal_local_only' };
  }
  try {
    const res = await reveal(filePath);
    if (!res || typeof res !== 'object') {
      return { ok: false, error: 'reveal_failed' };
    }
    return res;
  } catch (error) {
    return { ok: false, error: 'reveal_failed', message: error instanceof Error ? error.message : String(error) };
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback below.
    }
  }
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      textarea.remove();
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

export function joinAbsoluteFilePath(root: string, relPath: string): string {
  const trimmedRoot = root.trim();
  const trimmedRel = relPath.trim();
  if (!trimmedRel) return '';
  if (/^[A-Za-z]:[\\/]/.test(trimmedRel) || trimmedRel.startsWith('/')) {
    return trimmedRel;
  }
  if (!trimmedRoot) return '';
  const useBackslash = trimmedRoot.includes('\\') && !trimmedRoot.includes('/');
  const sep = useBackslash ? '\\' : '/';
  const cleanRoot = trimmedRoot.replace(/[\\/]+$/, '');
  const cleanRel = trimmedRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}
