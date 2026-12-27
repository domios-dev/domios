const dismissed = new Set<string>();
const owners = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeProviderUpdateNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function providerUpdateNoticeSnapshot(): number {
  return version;
}

export function isProviderUpdateNoticeDismissed(noticeKey: string): boolean {
  return dismissed.has(noticeKey);
}

export function dismissProviderUpdateNotice(noticeKey: string): void {
  if (dismissed.has(noticeKey)) return;
  dismissed.add(noticeKey);
  emit();
}

export function providerUpdateNoticeOwner(noticeKey: string): string | undefined {
  return owners.get(noticeKey);
}

export function claimProviderUpdateNotice(noticeKey: string, ownerId: string): boolean {
  if (dismissed.has(noticeKey)) return false;
  const current = owners.get(noticeKey);
  if (current === ownerId) return true;
  if (current !== undefined) return false;
  owners.set(noticeKey, ownerId);
  emit();
  return true;
}

export function releaseProviderUpdateNotice(noticeKey: string, ownerId: string): void {
  if (owners.get(noticeKey) !== ownerId) return;
  owners.delete(noticeKey);
  emit();
}

export function resetProviderUpdateNoticeStoreForTest(): void {
  dismissed.clear();
  owners.clear();
  emit();
}
