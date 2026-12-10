import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** Marks a portaled menu as part of the switcher, so its outside-click check leaves it open. */
export const ANCHORED_MENU_ATTR = 'data-vs-anchored-menu';

const GAP = 4;
const EDGE = 8;

/** Fixed coordinates under the anchor, flipped above it when the menu would run off the bottom. */
export function anchoredMenuPosition(
  anchor: Pick<DOMRect, 'top' | 'bottom' | 'right'>,
  menuHeight: number,
  viewport: { width: number; height: number },
): { top: number; right: number } {
  const right = Math.max(EDGE, viewport.width - anchor.right);
  const below = anchor.bottom + GAP;
  if (below + menuHeight <= viewport.height - EDGE) return { top: below, right };
  const above = anchor.top - GAP - menuHeight;
  return { top: Math.max(EDGE, above), right };
}

/**
 * A row's action menu, rendered on top of everything instead of inside the scrolling list,
 * so the list's edge can never cut off its lower items. It closes when the list scrolls or the
 * window resizes, since it would no longer sit by its row.
 */
export const AnchoredRowMenu: React.FC<{
  anchor: HTMLElement | null;
  label: string;
  className: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ anchor, label, className, onClose, children }) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor || !menuRef.current) return;
    setPosition(anchoredMenuPosition(anchor.getBoundingClientRect(), menuRef.current.offsetHeight,
      { width: window.innerWidth, height: window.innerHeight }));
  }, [anchor]);

  useLayoutEffect(() => {
    const close = (event: Event) => {
      if (event.type === 'scroll' && menuRef.current?.contains(event.target as Node)) return;
      onClose();
    };
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      className={className}
      {...{ [ANCHORED_MENU_ATTR]: '' }}
      style={position ? { top: position.top, right: position.right } : { top: 0, right: 0, visibility: 'hidden' }}
    >
      {children}
    </div>,
    document.body,
  );
};
