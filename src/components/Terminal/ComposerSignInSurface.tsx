import type { ReactNode } from "react";

export function ComposerSignInSurface({ children, overlay }: { children: ReactNode; overlay?: ReactNode }) {
  const covered = Boolean(overlay);
  return <div className="ct-composer-sign-in-surface">
    <div inert={covered || undefined} aria-hidden={covered || undefined}>{children}</div>
    {overlay && <div className="ct-composer-sign-in-overlay">{overlay}</div>}
  </div>;
}
