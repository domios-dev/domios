export type MediaInspectorKind = "video" | "model3d" | "compare";

export interface MediaInspectorTarget {
  kind: MediaInspectorKind;
  tabId?: string;
  src?: string;
  before?: string;
  after?: string;
  poster?: string;
  clip?: string;
  label?: string;
  meta?: string;
  pick?: string;
  source?: string;
}

export type MediaInspectorOpener = (target: MediaInspectorTarget) => void;

let configuredOpener: MediaInspectorOpener | null = null;

export function configureMediaInspector(opener: MediaInspectorOpener | null): void {
  configuredOpener = opener;
}

export function isMediaInspectorAvailable(): boolean {
  return configuredOpener !== null;
}

export function openMediaInspector(target: MediaInspectorTarget): boolean {
  if (!configuredOpener) return false;
  configuredOpener(target);
  return true;
}
