import { lazy, Suspense, useSyncExternalStore } from "react";
import { BusyState } from "../shared/BusyState";
import {
  closeImageEditor,
  getImageEditorRequest,
  recordMarkedPath,
  subscribeImageEditor,
} from "./imageEditorStore";
import { t } from "../../i18n";

const LazyImageMarkupEditor = lazy(() => import("./ImageMarkupEditor"));

export function ImageEditorHost() {
  const request = useSyncExternalStore(subscribeImageEditor, getImageEditorRequest, getImageEditorRequest);
  if (!request) return null;
  return (
    <Suspense
      fallback={(
        <div
          className="ct-fullscreen-backdrop fixed inset-0 z-[70] grid place-items-center"
          role="dialog"
          aria-modal="true"
          aria-label={t("Draw on {label}", { label: request.label })}
        >
          <BusyState inline label={t("Loading editor")} />
        </div>
      )}
    >
      <LazyImageMarkupEditor
        key={request.id}
        tabId={request.tabId}
        path={request.path}
        src={request.src}
        label={request.label}
        onMarked={(markedPath) => {
          recordMarkedPath(markedPath);
          request.onMarked?.(markedPath);
        }}
        onClose={closeImageEditor}
      />
    </Suspense>
  );
}
