import { lazy, Suspense } from "react";
import { BusyState } from "../shared/BusyState";
import { recordMarkedPath } from "./imageEditorStore";

const LazyImageMarkupEditor = lazy(() => import("./ImageMarkupEditor"));

export function ImageMarkupDialog({ tabId, path, src, label, onMarked, onClose }: {
  tabId?: string;
  path?: string;
  src?: string;
  label: string;
  onMarked: (path: string) => void;
  onClose: () => void;
}) {
  return (
    <Suspense
      fallback={(
        <div
          className="ct-fullscreen-backdrop fixed inset-0 z-[60] grid place-items-center"
          role="dialog"
          aria-modal="true"
          aria-label={`Draw on ${label}`}
        >
          <BusyState inline label="Loading editor" />
        </div>
      )}
    >
      <LazyImageMarkupEditor
        key={path ?? src ?? label}
        tabId={tabId}
        path={path}
        src={src}
        label={label}
        onMarked={(markedPath) => {
          recordMarkedPath(markedPath);
          onMarked(markedPath);
        }}
        onClose={onClose}
      />
    </Suspense>
  );
}
