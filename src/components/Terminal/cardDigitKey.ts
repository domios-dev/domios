/** The digit typed while the focus is on this tab's card, or 0. A key in the composer is only ever text. */
export function cardDigit(event: KeyboardEvent, tabId: string): number {
  const { target } = event;
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return 0;
  if (event.isComposing || event.keyCode === 229) return 0;
  if (!(target instanceof HTMLElement) || target.closest("input, textarea, select")) return 0;
  if (!target.closest(`[data-approval-tab="${tabId}"]`)) return 0;
  return /^[1-9]$/.test(event.key) ? Number(event.key) : 0;
}
