import { clamp } from "@codeterm/canvas-camera";
import { MARKER_OPACITY, type DrawingTool } from "./imageMarkupModel";

export function PenStrokeGlyph({ size = 20, color = "currentColor" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3.2 15.8C5.4 13.4 7.5 10.6 9.8 8.3C11.9 6.2 14.2 4.7 16.8 3.6C14.8 5.9 13.1 8.4 10.9 10.7C8.6 13.1 6.1 14.9 3.2 15.8Z"
        fill={color}
      />
    </svg>
  );
}

export function MarkerStrokeGlyph({ size = 20, color = "currentColor" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3.2 13.4L13.1 4.2L16.8 6.9L6.9 16.1L3.2 13.4Z"
        fill={color}
        fillOpacity={0.5}
      />
      <path
        d="M3.2 13.4L6.9 16.1"
        stroke={color}
        strokeWidth="1.2"
        strokeLinecap="butt"
      />
      <path
        d="M13.1 4.2L16.8 6.9"
        stroke={color}
        strokeWidth="1.2"
        strokeLinecap="butt"
      />
    </svg>
  );
}

export function BrushStrokeGlyph({ size = 20, color = "currentColor" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M3.5 14.5C6.8 14.2 9.4 11.2 11.6 8.6C13.4 6.5 15.2 5.4 16.8 5.2"
        stroke={color}
        strokeWidth="6.4"
        strokeLinecap="round"
        strokeOpacity="0.16"
      />
      <path
        d="M3.8 14.4C7 14 9.5 11.1 11.6 8.6C13.3 6.6 15 5.5 16.5 5.3"
        stroke={color}
        strokeWidth="3.8"
        strokeLinecap="round"
        strokeOpacity="0.38"
      />
      <path
        d="M4.2 14.2C7.2 13.7 9.6 11 11.6 8.6C13.2 6.7 14.8 5.7 16.2 5.5"
        stroke={color}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeOpacity="0.92"
      />
    </svg>
  );
}

export function EraserGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M11.6 4.4L16 8.8C16.6 9.4 16.6 10.3 16 10.9L11.2 15.7C10.9 16 10.5 16.2 10.1 16.2H6.5C6.1 16.2 5.7 16 5.4 15.7L3.8 14.1C3.2 13.5 3.2 12.6 3.8 12L9.5 6.3L11.6 4.4Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M7.6 8.2L12.6 13.2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M9.6 16.2H16.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export function BrushPreviewDab({
  tool,
  color,
  size,
  maxDiameter = 20,
}: {
  tool: DrawingTool;
  color: string;
  size: number;
  maxDiameter?: number;
}) {
  const ratio = clamp((size - 1) / 63, 0, 1);
  const diameter = Math.round(3 + ratio * (maxDiameter - 3));
  if (tool === "text") {
    return (
      <span
        aria-hidden="true"
        style={{
          color,
          fontSize: Math.round(10 + ratio * 6),
          fontWeight: 700,
          lineHeight: 1,
        }}
      >
        Aa
      </span>
    );
  }
  if (tool === "eraser") {
    return (
      <span
        aria-hidden="true"
        style={{
          width: diameter,
          height: diameter,
          borderRadius: 999,
          border: "1.5px solid var(--ct-fg)",
          background: "color-mix(in srgb, var(--ct-fg) 12%, transparent)",
        }}
      />
    );
  }
  if (tool === "marker") {
    const barW = clamp(Math.round(8 + ratio * (maxDiameter - 6)), 8, maxDiameter);
    const barH = Math.max(4, Math.round(barW * 0.34));
    return (
      <span
        aria-hidden="true"
        style={{
          width: barW,
          height: barH,
          borderRadius: 1,
          background: color,
          opacity: MARKER_OPACITY + 0.16,
          transform: "rotate(-32deg)",
        }}
      />
    );
  }
  if (tool === "brush") {
    const softSize = clamp(Math.round(5 + ratio * (maxDiameter - 3)), 5, maxDiameter + 2);
    return (
      <span
        aria-hidden="true"
        style={{
          width: softSize,
          height: softSize,
          borderRadius: 999,
          background: `radial-gradient(circle, ${color} 0%, ${color} 32%, transparent 74%)`,
        }}
      />
    );
  }
  if (tool === "arrow" || tool === "rectangle") {
    const thick = Math.max(2, Math.round(1.5 + ratio * 5));
    return (
      <span
        aria-hidden="true"
        style={{
          width: Math.min(16, maxDiameter - 2),
          height: thick,
          borderRadius: 999,
          background: color,
          transform: tool === "arrow" ? "rotate(-35deg)" : undefined,
        }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      style={{
        width: diameter,
        height: diameter,
        borderRadius: 999,
        background: color,
      }}
    />
  );
}
