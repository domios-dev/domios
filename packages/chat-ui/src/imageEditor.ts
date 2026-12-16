export interface ChatImageEditorTarget {
  path?: string;
  src?: string;
  label: string;
  tabId?: string;
}

export type ChatImageEditorOpener = (target: ChatImageEditorTarget) => void;

let configuredOpener: ChatImageEditorOpener | null = null;

export function configureImageEditor(opener: ChatImageEditorOpener | null): void {
  configuredOpener = opener;
}

export function isImageEditorAvailable(): boolean {
  return configuredOpener !== null;
}

export function openChatImageEditor(target: ChatImageEditorTarget): boolean {
  if (!configuredOpener || (!target.path && !target.src)) return false;
  configuredOpener(target);
  return true;
}
