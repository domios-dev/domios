import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

export function UsageDetailsDisclosure({ children }: { children: ReactNode }) {
  return <details className="ct-usage-details-disclosure">
    <summary className="cursor-pointer rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"><ChevronRight size={12} aria-hidden="true" /><span>Details</span></summary>
    <div className="pt-3">{children}</div>
  </details>;
}
