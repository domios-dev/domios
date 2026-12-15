import { ChevronRight } from "lucide-react";
import { useId, type ReactNode } from "react";
import "./toolcard/thoughtLine.css";

interface Props {
  testId?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  bodyClassName?: string;
  /** Stays inline beside the label whether or not the body is expanded. */
  status?: ReactNode;
  /** Quiet status note shown below the header while collapsed (e.g. parked waiting notice). */
  footer?: ReactNode;
  children: ReactNode;
}

/** Quiet, borderless disclosure row for host-delivered system frames; collapsed by default. */
export function SystemInboundRow({ testId = "chat-system-event", title, subtitle, expanded, onToggle, bodyClassName = "", status, footer, children }: Props) {
  const detailsId = useId();
  return (
    <div className="mb-1.5 w-full max-w-4xl min-w-0 mx-auto" role="status">
      <div data-testid={testId} className="min-w-0 py-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={onToggle}
            className="flex min-w-0 max-w-full w-fit items-center gap-1 rounded border-0 bg-transparent p-0 text-left hover:brightness-125 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
          >
            <span className="ct-thought-caption inline-flex min-w-0 items-center text-[11px] leading-[16px]">
              <span className="ct-thought-label truncate">{title}</span>
              {subtitle && (
                <>
                  <span aria-hidden="true" className="ct-thought-label shrink-0 whitespace-pre"> · </span>
                  <span className="ct-thought-label truncate">{subtitle}</span>
                </>
              )}
            </span>
            <ChevronRight
              aria-hidden="true"
              size={11}
              className={`shrink-0 ${expanded ? "rotate-90" : ""}`}
              style={{ color: "var(--ct-muted-fg)" }}
            />
          </button>
          {status}
        </div>
        {footer && <div className="mt-1">{footer}</div>}
        {expanded && (
          <div
            id={detailsId}
            className={`ct-thought-body ct-card__body--reveal mt-1.5 overflow-x-auto ${bodyClassName}`}
            style={{ color: "color-mix(in srgb, var(--ct-fg) 88%, var(--ct-muted-fg))" }}
          >
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
