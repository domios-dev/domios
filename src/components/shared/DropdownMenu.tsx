import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import type { ComponentProps } from "react";
import { AnchoredPopover, type AnchoredPopoverProps } from "./AnchoredPopover";
import { groupOptionsByLabel } from "../../lib/optionGroups";
import { useBackDismissal } from "../../lib/backDismissal";
import { DROPDOWN_OPEN_EVENT } from "./dropdownBus";
import { KebabGlyph } from "./RowMenuButton";
import { t } from "../../i18n";

const MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';
const MENU_NAVIGATION_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);
const TRIGGER_FOCUSABLE = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export interface DropdownMenuItem {
  label: string;
  "aria-label"?: string;
  labelContent?: ReactNode;
  /** The custom label lays out its own columns and truncation. */
  stretchLabelContent?: boolean;
  icon?: ReactNode;
  /** Short chip rendered beside the label (e.g. a model's catalog badge). */
  badge?: string;
  onClick?: () => void;
  submenu?: {
    label: string;
    description?: string;
    showDescription?: boolean;
    items: DropdownMenuEntry[];
  };
  /** Give the submenu its own trailing control and keep the main row actionable. */
  submenuTrigger?: "kebab";
  danger?: boolean;
  /** Renders inert (no click, no hover state) with reduced opacity — e.g. a
   *  group child's close action, replaced by an explanation via `title`. */
  disabled?: boolean;
  /** Inert but still focusable, so its `description` is announced as the reason. */
  unavailable?: boolean;
  /** Native tooltip text — mainly meant for the `disabled` explanation. */
  title?: string;
  /** Secondary line, exposed through `aria-describedby`. */
  description?: string;
  truncateDescription?: boolean;
  shortcut?: string;
  /** Keeps the menu open after activation so a toggle shows its new state. */
  keepOpen?: boolean;
  /** Present ⇒ the item is one choice in a set: `menuitemradio` + `aria-checked`. */
  selected?: boolean;
  /** Present ⇒ an independent on/off item: `menuitemcheckbox` + `aria-checked`. */
  checked?: boolean;
  /** A setting rather than a mark: the on/off item shows a small switch in both states. */
  switch?: boolean;
  "data-testid"?: string;
}

export interface DropdownMenuSeparator {
  separator: true;
  key: string;
}

/** A collapsible section of menu items under one heading. */
export interface DropdownMenuGroup {
  /** Heading text; an empty label renders the items with no header. */
  label: string;
  items: DropdownMenuItem[];
  /** Stable identity for collapse state; defaults to `label`. */
  groupKey?: string;
  "data-testid"?: string;
}

export type DropdownMenuEntry = DropdownMenuItem | DropdownMenuSeparator | DropdownMenuGroup;

function isSeparator(entry: DropdownMenuEntry): entry is DropdownMenuSeparator {
  return "separator" in entry;
}

function isGroup(entry: DropdownMenuEntry): entry is DropdownMenuGroup {
  return "items" in entry;
}

function groupKeyOf(group: DropdownMenuGroup): string {
  return group.groupKey ?? group.label;
}

export function DropdownGroupLabel({ expanded, children, onClick, onKeyDown, ...props }: Omit<ComponentProps<"button">, "aria-expanded"> & { expanded: boolean }) {
  return (
    <button
      {...props}
      type="button"
      aria-expanded={expanded}
      className="ct-menu-group-label"
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        if (!event.repeat) event.currentTarget.click();
      }}
    >
      {expanded ? <ChevronDown aria-hidden size={12} /> : <ChevronRight aria-hidden size={12} />}
      <span className="truncate">{children}</span>
    </button>
  );
}

function itemKey(item: DropdownMenuItem): string {
  return item["data-testid"] ?? item.label;
}

function menuItemRole(item: DropdownMenuItem): "menuitem" | "menuitemradio" | "menuitemcheckbox" {
  if (item.checked !== undefined) return "menuitemcheckbox";
  return item.selected === undefined ? "menuitem" : "menuitemradio";
}

/** Every actionable item, flattening groups — submenu lookups and focus walks
 *  operate on leaves, never on section wrappers. */
function leafItems(entries: DropdownMenuEntry[]): DropdownMenuItem[] {
  const out: DropdownMenuItem[] = [];
  for (const entry of entries) {
    if (isSeparator(entry)) continue;
    if (isGroup(entry)) out.push(...entry.items);
    else out.push(entry);
  }
  return out;
}

type PendingFocus = { kind: "submenu" } | { kind: "parent"; key: string };

interface DropdownMenuProps {
  placement?: AnchoredPopoverProps["placement"];
  maxWidth?: number;
  margin?: AnchoredPopoverProps["margin"];
  items: DropdownMenuEntry[] | (() => DropdownMenuEntry[]);
  trigger: ReactNode;
  /** Extra class on the trigger wrapper */
  className?: string;
  header?: ReactNode;
  contextMenuTargetRef?: RefObject<HTMLElement | null>;
  menuLabel?: string;
  opaque?: boolean;
  menuTestId?: string;
  disabled?: boolean;
  /** Pixel cap on the open menu; content beyond it scrolls internally. */
  maxHeight?: number;
  onOpenChange?: (open: boolean) => void;
  /** A pointer open focuses the first item, as a keyboard open does; by default it leaves focus where it was. */
  focusOnPointerOpen?: boolean;
}

/**
 * Compact dropdown menu anchored to a trigger element.
 * Renders via portal to escape overflow/transform containers.
 * Closes on click outside, Escape, or item click.
 */
export function DropdownMenu({
  placement,
  maxWidth,
  margin,
  items: sourceItems,
  trigger,
  className,
  header,
  contextMenuTargetRef,
  menuLabel,
  opaque = false,
  menuTestId,
  disabled,
  maxHeight,
  onOpenChange,
  focusOnPointerOpen = false,
}: DropdownMenuProps) {
  menuLabel = menuLabel ?? t("Actions");
  const [open, setOpen] = useState(false);
  const items = typeof sourceItems === "function" ? open ? sourceItems() : [] : sourceItems;
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set<string>());
  const focusOnOpenRef = useRef<"first" | "last" | false>(false);
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  const triggerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [submenuKey, setSubmenuKey] = useState<string | null>(null);
  const [pageDirection, setPageDirection] = useState<"forward" | "back" | null>(null);
  const [pageWidth, setPageWidth] = useState<number | null>(null);
  const ownerRef = useRef(Symbol("dropdown"));
  const [contextPoint, setContextPoint] = useState<{ x: number; y: number } | null>(null);
  const returnFrameRef = useRef<HTMLIFrameElement | null>(null);
  const descriptionIdBase = useId();
  const menuId = useId();
  const activeSubmenu = submenuKey === null
    ? undefined
    : leafItems(items).find((item) => item.submenu !== undefined && itemKey(item) === submenuKey)?.submenu;
  const inSubmenu = activeSubmenu !== undefined;
  const visibleEntries = activeSubmenu?.items ?? items;
  const announceOpen = useCallback(() => {
    document.dispatchEvent(new window.CustomEvent(DROPDOWN_OPEN_EVENT, { detail: ownerRef.current }));
  }, []);

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  });

  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);

  const toggle = useCallback((e: React.MouseEvent | React.PointerEvent | React.KeyboardEvent, focusFirstItem = false) => {
    e.stopPropagation();
    e.preventDefault();
    if (open) {
      setOpen(false);
      return;
    }
    announceOpen();
    setContextPoint(null);
    focusOnOpenRef.current = focusFirstItem ? "first" : false;
    pendingFocusRef.current = null;
    setSubmenuKey(null);
    setPageDirection(null);
    setPageWidth(null);
    setOpen(true);
  }, [announceOpen, open]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setSubmenuKey(null);
    pendingFocusRef.current = null;
    if (restoreFocus) triggerRef.current?.querySelector<HTMLElement>(TRIGGER_FOCUSABLE)?.focus();
  }, []);
  useBackDismissal(open, () => closeMenu(false));

  const toggleGroup = useCallback((key: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const enterSubmenu = useCallback((key: string) => {
    pendingFocusRef.current = { kind: "submenu" };
    setPageWidth((width) => width ?? menuRef.current?.offsetWidth ?? null);
    setPageDirection("forward");
    setSubmenuKey(key);
  }, []);

  const leaveSubmenu = useCallback(() => {
    if (submenuKey === null) return;
    pendingFocusRef.current = { kind: "parent", key: submenuKey };
    setPageDirection("back");
    setSubmenuKey(null);
  }, [submenuKey]);

  const moveFocus = useCallback((key: string) => {
    const menuItems = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR) ?? []);
    if (menuItems.length === 0) return;
    const current = menuItems.indexOf(document.activeElement as HTMLElement);
    const next = key === "Home"
      ? 0
      : key === "End"
        ? menuItems.length - 1
        : key === "ArrowDown"
          ? (current + 1) % menuItems.length
          : (current <= 0 ? menuItems.length : current) - 1;
    menuItems[next]?.focus();
  }, []);

  // Keys typed into an app iframe never reach this document, so an open menu takes focus back from it.
  useEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    if (active?.tagName !== "IFRAME") {
      returnFrameRef.current = null;
      return;
    }
    returnFrameRef.current = active as HTMLIFrameElement;
    menuRef.current?.focus({ preventScroll: true });
  }, [contextPoint, open]);

  const dismissByEscape = useCallback((restoreFocus: boolean) => {
    const frame = returnFrameRef.current;
    returnFrameRef.current = null;
    closeMenu(restoreFocus && !frame?.isConnected);
    if (frame?.isConnected) frame.focus();
  }, [closeMenu]);

  useEffect(() => {
    if (!open || !focusOnOpenRef.current) return;
    const focus = focusOnOpenRef.current;
    focusOnOpenRef.current = false;
    moveFocus(focus === "last" ? "End" : "Home");
  }, [moveFocus, open]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    const menu = menuRef.current;
    if (!pending || !open || !menu) return;
    pendingFocusRef.current = null;
    const focusable = Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
    const target = pending.kind === "submenu"
      ? focusable.find((element) => !element.hasAttribute("data-menu-back")) ?? focusable[0]
      : focusable.find((element) => element.getAttribute("data-menu-key") === pending.key);
    target?.focus();
  }, [open, submenuKey]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node) &&
          triggerRef.current && !triggerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler, true);
    return () => document.removeEventListener("mousedown", handler, true);
  }, [open]);

  // Only an open menu has anything to close; every mounted tab keeps several closed menus.
  useEffect(() => {
    if (!open) return;
    const handleOtherDropdown = (event: Event) => {
      if ((event as CustomEvent<symbol>).detail === ownerRef.current) return;
      setOpen(false);
      setSubmenuKey(null);
    };
    document.addEventListener(DROPDOWN_OPEN_EVENT, handleOtherDropdown);
    return () => document.removeEventListener(DROPDOWN_OPEN_EVENT, handleOtherDropdown);
  }, [open]);

  useEffect(() => {
    const target = contextMenuTargetRef?.current;
    if (!target) return;
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      announceOpen();
      focusOnOpenRef.current = false;
      pendingFocusRef.current = null;
      setContextPoint({ x: event.clientX, y: event.clientY });
      setSubmenuKey(null);
      setPageDirection(null);
      setPageWidth(null);
      setOpen(true);
    };
    target.addEventListener("contextmenu", handleContextMenu);
    return () => target.removeEventListener("contextmenu", handleContextMenu);
  }, [announceOpen, contextMenuTargetRef]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (inSubmenu) {
        leaveSubmenu();
        return;
      }
      const active = document.activeElement;
      // A pointer open leaves focus where it was; when that is nowhere, Escape lands on the trigger rather than body.
      const focusLost = !active || active === document.body;
      dismissByEscape(focusLost || Boolean(menuRef.current?.contains(active) || triggerRef.current?.contains(active)));
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [dismissByEscape, inSubmenu, leaveSubmenu, open]);

  const activate = (item: DropdownMenuItem) => {
    if (item.disabled || item.unavailable) return;
    if (item.submenu && item.submenuTrigger !== "kebab") {
      enterSubmenu(itemKey(item));
      return;
    }
    if (!item.keepOpen) closeMenu(true);
    item.onClick?.();
  };

  const triggerWithPopup = isValidElement(trigger)
    ? cloneElement(trigger as ReactElement<Record<string, unknown>>, {
      "aria-haspopup": "menu",
      "aria-expanded": open,
      "aria-controls": menuId,
    })
    : trigger;

  const submenuParentAt = (element: EventTarget): DropdownMenuItem | undefined => {
    const key = (element as HTMLElement).getAttribute?.("data-menu-key");
    if (!key) return undefined;
    return leafItems(visibleEntries).find(
      (item) => item.submenu !== undefined && !item.disabled && itemKey(item) === key,
    );
  };

  return (
    <>
      <div
        ref={triggerRef}
        onPointerDown={disabled ? undefined : (event) => toggle(event, focusOnPointerOpen)}
        onPointerUp={(e) => e.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          if (!disabled && event.detail === 0) toggle(event, true);
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if ((event.key === "Enter" || event.key === " ") && !event.repeat) {
            toggle(event, true);
            return;
          }
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            toggle(event, true);
            if (event.key === "ArrowUp") focusOnOpenRef.current = "last";
            return;
          }
          if (!open || (event.key !== "Escape" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") dismissByEscape(true);
          else moveFocus("Home");
        }}
        className={className}
      >
        {triggerWithPopup}
      </div>
      {!open && <div id={menuId} role="menu" aria-label={menuLabel} hidden />}
      <AnchoredPopover open={open} anchor={contextPoint ?? triggerRef} placement={placement} width={maxWidth} margin={margin} gap={contextPoint ? 0 : 2} shift portalContainer={triggerRef.current?.closest('[aria-modal="true"]')}>
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            tabIndex={-1}
            aria-label={menuLabel}
            data-testid={menuTestId}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") {
                event.preventDefault();
                if (inSubmenu) leaveSubmenu();
                else dismissByEscape(true);
                return;
              }
              if (event.key === "Tab") {
                closeMenu(true);
                return;
              }
              if (event.key === "ArrowLeft" && inSubmenu) {
                event.preventDefault();
                leaveSubmenu();
                return;
              }
              if (event.key === "ArrowRight" && !inSubmenu) {
                const parent = submenuParentAt(event.target);
                if (!parent) return;
                event.preventDefault();
                enterSubmenu(itemKey(parent));
                return;
              }
              if (!MENU_NAVIGATION_KEYS.has(event.key)) return;
              event.preventDefault();
              moveFocus(event.key);
            }}
            aria-description={activeSubmenu?.showDescription ? undefined : activeSubmenu?.description}
            aria-describedby={activeSubmenu?.showDescription && activeSubmenu.description ? `${descriptionIdBase}-submenu` : undefined}
            className={`ct-menu w-max${opaque || triggerRef.current?.closest('[aria-modal="true"]') ? " ct-menu--opaque" : ""}`}
            style={{ width: maxWidth ?? (inSubmenu && pageWidth ? pageWidth : undefined), maxHeight, maxWidth }}
          >
            <div key={submenuKey ?? "root"} className="ct-menu-page" data-direction={pageDirection ?? undefined}>
            {activeSubmenu ? (
              <div className="ct-menu-head">
                <button
                  type="button"
                  role="menuitem"
                  data-menu-back=""
                  className="ct-menu-row ct-menu-back"
                  onClick={(e) => {
                    e.stopPropagation();
                    leaveSubmenu();
                  }}
                >
                  <span className="ct-menu-row__icon"><ChevronLeft aria-hidden size={14} /></span>
                  <span className="min-w-0 flex-1 truncate">{activeSubmenu.label}</span>
                </button>
                {activeSubmenu.showDescription && activeSubmenu.description && <p id={`${descriptionIdBase}-submenu`}
                  className="ct-menu-row__description min-w-0 max-w-full whitespace-normal px-3 pb-2 [overflow-wrap:anywhere]">{activeSubmenu.description}</p>}
              </div>
            ) : header}
            {visibleEntries.map((entry, i) => isSeparator(entry) ? (
              <div key={`separator:${entry.key}`} role="separator" className="ct-menu-separator" />
            ) : isGroup(entry) ? (
              <div key={`group:${groupKeyOf(entry)}`} role="group" aria-label={entry.label || undefined}>
                {entry.label && (
                  <DropdownGroupLabel
                    role="menuitem"
                    expanded={!collapsedGroups.has(groupKeyOf(entry))}
                    data-testid={entry["data-testid"]}
                    onClick={() => toggleGroup(groupKeyOf(entry))}
                  >
                    {entry.label}
                  </DropdownGroupLabel>
                )}
                {!collapsedGroups.has(groupKeyOf(entry)) && entry.items.map((item, j) => (
                  <DropdownMenuRow
                    key={`${groupKeyOf(entry)}:${item.label}:${j}`}
                    item={item}
                    descriptionId={`${descriptionIdBase}-${i}-${j}`}
                    onActivate={() => activate(item)}
                    onOpenSubmenu={() => enterSubmenu(itemKey(item))}
                  />
                ))}
              </div>
            ) : (
              <DropdownMenuRow
                key={`${entry.label}:${i}`}
                item={entry}
                descriptionId={`${descriptionIdBase}-${i}`}
                onActivate={() => activate(entry)}
                onOpenSubmenu={() => enterSubmenu(itemKey(entry))}
              />
            ))}
            </div>
          </div>
      </AnchoredPopover>
    </>
  );
}

function DropdownMenuRow({
  item,
  descriptionId,
  onActivate,
  onOpenSubmenu,
}: {
  item: DropdownMenuItem;
  descriptionId: string;
  onActivate: () => void;
  onOpenSubmenu: () => void;
}) {
  const separateSubmenu = Boolean(item.submenu && item.submenuTrigger === "kebab");
  const row = (
    <button
      type="button"
      role={menuItemRole(item)}
      aria-label={item["aria-label"] ?? (item.labelContent === undefined && !item.truncateDescription ? undefined : item.label)}
      aria-checked={item.checked ?? item.selected}
      aria-haspopup={item.submenu && !separateSubmenu ? "menu" : undefined}
      aria-expanded={item.submenu && !separateSubmenu ? false : undefined}
      aria-disabled={item.unavailable || undefined}
      aria-describedby={item.description ? descriptionId : undefined}
      data-menu-key={item.submenu && !separateSubmenu ? itemKey(item) : undefined}
      data-testid={item["data-testid"]}
      data-danger={item.danger ? "true" : undefined}
      title={item.title}
      disabled={item.disabled}
      onClick={(e) => {
        e.stopPropagation();
        onActivate();
      }}
      onKeyDown={(event) => {
        if ((event.key !== "Enter" && event.key !== " ") || event.repeat) return;
        event.preventDefault();
        onActivate();
      }}
      className="ct-menu-row"
    >
      {item.icon && <span className="ct-menu-row__icon">{item.icon}</span>}
      <span className="min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={item.stretchLabelContent ? "flex min-w-0 flex-1" : "truncate"}>{item.labelContent ?? item.label}</span>
          {item.badge && (
            <span
              data-badge-for={item["data-testid"]}
              className="shrink-0 rounded px-1 py-px text-[9px] font-medium uppercase tracking-wide text-[var(--ct-accent)]"
              style={{ background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 18%, transparent)" }}
            >
              {item.badge}
            </span>
          )}
        </span>
        {item.description && (
          <span id={descriptionId} className={`ct-menu-row__description${item.truncateDescription ? " !whitespace-nowrap truncate" : ""}`}>
            {item.description}
          </span>
        )}
      </span>
      {item.shortcut && <kbd className="ct-menu-row__shortcut">{item.shortcut}</kbd>}
      {item.switch && item.checked !== undefined
        ? <span aria-hidden className="ct-menu-row__switch" data-on={item.checked ? "true" : "false"}><span /></span>
        : item.checked === true && <Check aria-hidden size={14} className="ct-menu-row__check shrink-0" />}
      {item.submenu && !separateSubmenu && <ChevronRight aria-hidden size={14} className="ct-menu-row__chevron" />}
    </button>
  );
  if (!separateSubmenu) return row;
  return (
    <div role="none" className="flex items-center gap-0.5">
      {row}
      <button type="button" role="menuitem" className="ct-row-kebab shrink-0"
        aria-label={t("Actions for {label}", { label: item.label })} aria-haspopup="menu" aria-expanded={false}
        data-menu-key={itemKey(item)} disabled={item.disabled || item.unavailable}
        onClick={(event) => { event.stopPropagation(); onOpenSubmenu(); }}>
        <KebabGlyph />
      </button>
    </div>
  );
}

export interface DropdownSelectOption {
  value: string;
  label: string;
  ariaLabel?: string;
  description?: string;
  disabled?: boolean;
  unavailable?: boolean;
  /** Native-title suffix appended to the label (e.g. " (not installed)"). */
  suffix?: string;
  /** Short chip rendered beside the option label. */
  badge?: string;
  /** Section heading; options sharing it render together under one collapsible
   *  header. Options without a group stay in a headerless section. */
  group?: string;
  /** Rich row content in the open menu (an icon, a quiet state word); `label` still names it. */
  content?: ReactNode;
  /** Give rich option content the available row width. */
  stretchLabelContent?: boolean;
}

export const TOUCH_SELECT_HEIGHT = "min-h-9 pointer-coarse:min-h-11";

/** The closed look of every value picker: a pill that names the current choice, with a trailing chevron. */

export const SELECT_TRIGGER = "flex items-center gap-2 w-full min-w-0 px-3 py-1.5 rounded-full border border-[var(--ct-border)] bg-[var(--ct-bg)] text-[12px] text-[var(--ct-fg)] outline-none disabled:opacity-40";

/**
 * A value-picker built on {@link DropdownMenu}. Same portal-rendered menu
 * (escapes transform/overflow-hidden ancestors and layers cleanly above the
 * WebGL xterm canvas), so it replaces native `<select>` without the native
 * popup's compositor flicker over the canvas. The trigger shows the current
 * selection; each option sets its value on click and exposes its selected state.
 */
export function DropdownSelect({
  options,
  value,
  onChange,
  disabled,
  placeholder,
  leading,
  trailing,
  iconOnly = false,
  prefix,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
  menuMaxHeight,
  className,
  "data-testid": testId,
  focusOnPointerOpen,
  selectionIndicator = "check",
}: {
  options: DropdownSelectOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  /** Leading adornment inside the trigger (e.g. a provider AgentIcon). */
  leading?: ReactNode;
  trailing?: ReactNode;
  iconOnly?: boolean;
  /** Static label shown before the value so the control names itself, e.g.
   *  "Effort" → "Effort Medium". */
  prefix?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  /** Pixel cap on the open menu; longer lists scroll internally. */
  menuMaxHeight?: number;
  className?: string;
  "data-testid"?: string;
  focusOnPointerOpen?: boolean;
  /** Use the selected-row background without a check icon for machine choices. */
  selectionIndicator?: "check" | "highlight";
}) {
  const selected = options.find((o) => o.value === value);
  const label = selected?.label ?? placeholder ?? "";
  const accessibleLabel = ariaLabel ? `${ariaLabel}: ${label}` : prefix ? `${prefix}: ${label}` : undefined;
  const badge = selected?.badge;
  const toItem = (o: DropdownSelectOption): DropdownMenuItem => ({
    label: o.suffix ? `${o.label}${o.suffix}` : o.label,
    "aria-label": o.ariaLabel,
    labelContent: o.content,
    stretchLabelContent: o.stretchLabelContent,
    description: o.description,
    unavailable: o.unavailable,
    badge: o.badge,
    disabled: o.disabled,
    icon: selectionIndicator === "check"
      ? o.value === value ? <Check size={14} /> : <span className="w-3.5 h-3.5" />
      : undefined,
    selected: o.value === value,
    onClick: () => onChange(o.value),
    "data-testid": testId ? `${testId}-option-${o.value}` : undefined,
  });
  const groups = groupOptionsByLabel(options);
  const items: DropdownMenuEntry[] = groups
    ? groups.map((section) => ({
      label: section.label,
      items: section.options.map(toItem),
      "data-testid": testId && section.label ? `${testId}-group-${section.label}` : undefined,
    }))
    : options.map(toItem);

  const trigger = (
    <button
      type="button"
      data-testid={testId}
      data-value={value}
      disabled={disabled}
      aria-label={accessibleLabel}
      aria-describedby={ariaDescribedBy}
      title={iconOnly ? accessibleLabel : undefined}
      className={`${SELECT_TRIGGER} ${className ?? ""}`}
    >
      {leading}
      {!iconOnly && <>
        {prefix && (
          <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-[var(--ct-muted-fg)]">
            {prefix}
          </span>
        )}
        <span className="flex-1 min-w-0 truncate text-left">{label}</span>
        {badge && (
          <span
            data-testid={testId ? `${testId}-badge` : undefined}
            className="shrink-0 rounded px-1 py-px text-[9px] font-medium uppercase tracking-wide text-[var(--ct-accent)]"
            style={{ background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 18%, transparent)" }}
          >
            {badge}
          </span>
        )}
        {trailing}
        <ChevronDown size={12} className="shrink-0 text-[var(--ct-muted-fg)]" />
      </>}
    </button>
  );

  return (
    <DropdownMenu
      items={items}
      trigger={trigger}
      className={iconOnly ? undefined : "w-full min-w-0"}
      maxWidth={iconOnly ? 280 : undefined}
      placement={iconOnly ? "bottom-end" : undefined}
      menuLabel={iconOnly ? ariaLabel : undefined}
      maxHeight={menuMaxHeight}
      disabled={disabled}
      focusOnPointerOpen={focusOnPointerOpen}
    />
  );
}
