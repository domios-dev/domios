import type { SVGProps } from "react";

export interface CanvasGlyphProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  size?: number | string;
  strokeWidth?: number | string;
}

/** Spatial board glyph matching the 24px Lucide/Domios icon family (3..21 grid, round joins). */
export function CanvasGlyph({ size = 14, strokeWidth = 1.65, className, ...rest }: CanvasGlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      {...rest}
    >
      <rect x="3" y="3" width="9.5" height="7.5" rx="2" />
      <circle cx="18" cy="6.75" r="2.75" />
      <rect x="3" y="14" width="6" height="7" rx="1.75" />
      <rect x="12.5" y="13" width="8.5" height="8" rx="2" />
    </svg>
  );
}
