import type {
  FloatingAppRect,
  ShellBounds,
  ViewportSize,
} from "../Apps/workspaceAppWindowModel";

export const LIVE_TRANSCRIPT_DEFAULT_WIDTH = 420;
export const LIVE_TRANSCRIPT_DEFAULT_HEIGHT = 440;
export const LIVE_TRANSCRIPT_COMPOSER_GAP_PX = 12;
export const LIVE_TRANSCRIPT_SHELL_MARGIN_PX = 8;

const REMEMBERED_RECT_STORAGE_KEY = "codeterm.liveTranscriptFloatingRect.v1";

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function computeComposerAnchoredFloatingRect(
  composerRect: RectLike | null | undefined,
  shellBounds: ShellBounds,
  size: { width?: number; height?: number } = {},
): FloatingAppRect {
  const margin = LIVE_TRANSCRIPT_SHELL_MARGIN_PX;
  const maxWidth = Math.max(280, Math.round(shellBounds.width - margin * 2));
  const maxHeight = Math.max(220, Math.round(shellBounds.height - margin * 2));
  const width = Math.min(size.width ?? LIVE_TRANSCRIPT_DEFAULT_WIDTH, maxWidth);
  const height = Math.min(size.height ?? LIVE_TRANSCRIPT_DEFAULT_HEIGHT, maxHeight);

  const rawX = composerRect
    ? composerRect.right - width
    : shellBounds.left + shellBounds.width - width - margin;
  const rawY = composerRect
    ? composerRect.top - height - LIVE_TRANSCRIPT_COMPOSER_GAP_PX
    : shellBounds.top + shellBounds.height - height - 96;

  const minX = Math.round(shellBounds.left + margin);
  const maxX = Math.max(minX, Math.round(shellBounds.left + shellBounds.width - width - margin));
  const minY = Math.round(shellBounds.top + margin);
  const maxY = Math.max(minY, Math.round(shellBounds.top + shellBounds.height - height - margin));

  return {
    x: Math.max(minX, Math.min(maxX, Math.round(rawX))),
    y: Math.max(minY, Math.min(maxY, Math.round(rawY))),
    width,
    height,
  };
}

export function readShellBoundsForAnchor(viewport: ViewportSize): ShellBounds {
  if (typeof document !== "undefined") {
    const shell = document.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]');
    const rect = shell?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }
  }
  return { left: 0, top: 0, width: viewport.width, height: viewport.height };
}

export function readRememberedLiveTranscriptRect(): FloatingAppRect | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(REMEMBERED_RECT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FloatingAppRect> | null;
    if (
      !parsed ||
      typeof parsed.x !== "number" ||
      typeof parsed.y !== "number" ||
      typeof parsed.width !== "number" ||
      typeof parsed.height !== "number"
    ) {
      return null;
    }
    if (
      !Number.isFinite(parsed.x) ||
      !Number.isFinite(parsed.y) ||
      !Number.isFinite(parsed.width) ||
      !Number.isFinite(parsed.height)
    ) {
      return null;
    }
    return {
      x: Math.round(parsed.x),
      y: Math.round(parsed.y),
      width: Math.round(parsed.width),
      height: Math.round(parsed.height),
    };
  } catch {
    return null;
  }
}

export function saveRememberedLiveTranscriptRect(rect: FloatingAppRect): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      REMEMBERED_RECT_STORAGE_KEY,
      JSON.stringify({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }),
    );
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function clearRememberedLiveTranscriptRect(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(REMEMBERED_RECT_STORAGE_KEY);
  } catch {
    // Ignore storage errors in tests.
  }
}
