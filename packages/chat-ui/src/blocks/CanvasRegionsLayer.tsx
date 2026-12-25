import { t, type DsCanvasRegion } from "@codeterm/chat-core";
import { regionLabelNamesOwner } from "./canvasBlockModel";

export interface CanvasRegionsLayerProps {
  regions: readonly DsCanvasRegion[];
}

/** Calm, theme-token named region frames rendered behind canvas items in both Canvas App and chat `<ds-canvas>`. */
export function CanvasRegionsLayer({ regions }: CanvasRegionsLayerProps) {
  if (regions.length === 0) return null;
  return (
    <div data-canvas-regions-layer="" aria-label="Canvas regions" style={{ pointerEvents: "none" }}>
      {regions.map((region) => {
        const accent = region.color?.trim() || "var(--ct-border)";
        const owner = region.owner_label?.trim() || undefined;
        const showOwnerChip = Boolean(owner && !regionLabelNamesOwner(region.name, owner));
        return (
          <section
            key={region.id}
            data-canvas-region={region.id}
            data-canvas-region-owner={owner}
            aria-label={showOwnerChip ? t("{name}, owned by {owner}", { name: region.name, owner: owner ?? "" }) : region.name}
            className="rounded-lg px-2.5 pt-2"
            style={{
              position: "absolute",
              left: region.x,
              top: region.y,
              width: region.w,
              height: region.h,
              borderWidth: 1,
              borderStyle: "dashed",
              borderColor: accent,
              background: `color-mix(in srgb, ${accent} 6%, transparent)`,
              boxSizing: "border-box",
              pointerEvents: "none",
            }}
          >
            <div data-canvas-region-header="" className="inline-flex max-w-full items-center gap-1.5">
              <span
                data-canvas-region-label=""
                className="inline-flex min-w-0 items-center truncate rounded-md border px-2 py-0.5 text-[11px] font-medium leading-tight"
                style={{
                  borderColor: accent,
                  background: "color-mix(in srgb, var(--ct-surface) 92%, transparent)",
                  color: "var(--ct-fg)",
                }}
              >
                {region.name}
              </span>
              {showOwnerChip && (
                <span
                  data-canvas-region-claim-chip={owner}
                  className="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-normal leading-tight"
                  style={{
                    borderColor: "var(--ct-border)",
                    background: "color-mix(in srgb, var(--ct-surface) 92%, transparent)",
                    color: "var(--ct-muted-fg)",
                  }}
                >
                  {owner}
                </span>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
