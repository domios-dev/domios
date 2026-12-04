import type { ReactNode, Ref } from "react";

export function ComposerCard({ children, header, footer, toolbar, dictating, ref }: {
  children: ReactNode;
  header?: ReactNode;
  footer?: ReactNode;
  toolbar?: ReactNode;
  dictating?: "starting" | "listening" | "finishing";
  ref?: Ref<HTMLDivElement>;
}) {
  return <div ref={ref} role="group" aria-label="Message composer" data-testid="composer-input-shell" data-dictating={dictating} className="ct-composer-card relative flex min-w-0 flex-1 flex-col">
    {header && <div className="flex flex-wrap items-center gap-1 px-3 pt-2">{header}</div>}
    <div className="ct-composer-row relative flex min-w-0 items-center gap-2 px-3.5 py-0">{children}</div>
    {footer && <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2">{footer}</div>}
    {toolbar && <div className="ct-composer-toolbar">{toolbar}</div>}
  </div>;
}
