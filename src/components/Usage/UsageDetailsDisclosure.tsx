import type { ReactNode } from "react";

export function UsageDetailsDisclosure({ children }: { children: ReactNode }) {
  return <details className="ct-usage-details-disclosure">
    <summary className="cursor-pointer rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]">Details</summary>
    <div className="pt-3">{children}</div>
  </details>;
}
