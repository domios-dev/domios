import { useLayoutEffect, useState } from "react";

export const BACKGROUND_WORK_SHOW_DELAY_MS = 20_000;

export function useBackgroundProcessChipVisibility(tabId: string, operationKey: string | null): boolean {
  const key = operationKey === null ? null : JSON.stringify([tabId, operationKey]);
  const [visibleFor, setVisibleFor] = useState<string | null>(null);
  useLayoutEffect(() => {
    setVisibleFor(null);
    if (key === null) return;
    const timer = window.setTimeout(() => setVisibleFor(key), BACKGROUND_WORK_SHOW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [key]);
  return key !== null && visibleFor === key;
}