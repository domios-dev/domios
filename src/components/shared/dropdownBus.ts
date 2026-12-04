export const DROPDOWN_OPEN_EVENT = "codeterm:dropdown-open";

/** Every open dropdown closes when another announces itself; a nameless announcement closes them all. */
export function closeDropdownMenus(): void {
  document.dispatchEvent(new window.CustomEvent(DROPDOWN_OPEN_EVENT, { detail: null }));
}
