import type { DsCanvasRegion } from "@codeterm/chat-core";

export interface CanvasRegionsLayerProps {
  regions: readonly DsCanvasRegion[];
}

/** Calm, theme-token named region frames rendered behind canvas items in both Canvas App and chat `<ds-canvas>`. */
export function CanvasRegionsLayer({ regions }: CanvasRegionsLayerProps) {
  if (regions.length === 0) return null;
  return (
    <div data-canvas-regions-layer="" aria-label="Canvas regions" style={{ pointerEvents: "none" }}>
      {regions.map((region) => {
        const accent = region.color ?? "var(--ct-border)";
        const showOwner = Boolean(region.owner_label && region.owner_label !== region.name);
        return (
          <section
            key={region.id}
            data-canvas-region={region.id}
            data-canvas-region-owner={region.owner_label ?? undefined}
            aria-label={showOwner ? `${region.name}, owned by ${region.owner_label}` : region.name}
            className="rounded-lg"
            style={{
              position: "absolute",
              left: region.x,
              top: region.y,
              width: region.w,
              height: region.h,
              border: `1px dashed ${accent}`,
              background: `color-mix(in srgb, ${accent} 6%, transparent)`,
              boxSizing: "border-box",
              pointerEvents: "none",
            }}
          >
            <div
              className="inline-flex max-w-full items-center gap-1.5 rounded-br-md rounded-tl-lg border-b border-r px-2.5 py-1 text-[11px] font-medium"
              style={{
                borderColor: accent,
                background: "color-mix(in srgb, var(--ct-surface) 92%, transparent)",
                color: "var(--ct-fg)",
              }}
            >
              <span className="truncate">{region.name}</span>
              {showOwner && (
                <span className="shrink-0 font-normal text-[var(--ct-muted-fg)]">
                  · {region.owner_label}
                </span>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
