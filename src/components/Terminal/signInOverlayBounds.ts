type Edges = { left: number; right: number; bottom: number };

export function signInOverlayBounds(surface: Edges, card: Edges, viewport: { top: number; height: number }) {
  return {
    left: card.left - surface.left,
    right: surface.right - card.right,
    bottom: surface.bottom - card.bottom,
    height: Math.max(0, Math.min(viewport.height - 24, card.bottom - viewport.top - 12)),
  };
}
