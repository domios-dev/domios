import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "@codeterm/chat-core";
import { loadLocalArtifact } from "../localArtifactLoader";

interface PdfInfo {
  size: number;
  limit: number;
}

export function usePdfPreview(path: string, tabId?: string) {
  const [info, setInfo] = useState<PdfInfo | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [requested, setRequested] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lifecycle = useRef<{ controller: AbortController; url: string | null; reading: boolean } | null>(null);
  const viewerAvailable = typeof navigator !== "undefined" && navigator.pdfViewerEnabled === true;

  useEffect(() => {
    const current = { controller: new AbortController(), url: null as string | null, reading: false };
    lifecycle.current = current;
    setInfo(null);
    setUrl(null);
    setError("");
    setLoading(false);
    setRequested(false);
    void loadLocalArtifact(path, "pdf-info", tabId, undefined, current.controller.signal).then(file => {
      const value: unknown = JSON.parse(file.data);
      if (!value || typeof value !== "object" || !("size" in value) || !("limit" in value)
        || typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0
        || typeof value.limit !== "number" || !Number.isSafeInteger(value.limit) || value.limit <= 0) {
        throw new Error(t("PDF preview is unavailable."));
      }
      if (!current.controller.signal.aborted) setInfo({ size: value.size, limit: value.limit });
    }).catch((failure: unknown) => {
      if (!current.controller.signal.aborted) setError(failure instanceof Error ? failure.message : t("PDF preview is unavailable."));
    });
    return () => {
      current.controller.abort();
      if (current.url) URL.revokeObjectURL(current.url);
      if (lifecycle.current === current) lifecycle.current = null;
    };
  }, [path, tabId, attempt]);

  const canShow = viewerAvailable && info !== null && info.size <= info.limit;
  const show = useCallback(() => setRequested(true), []);
  useEffect(() => {
    const current = lifecycle.current;
    if (!requested || !canShow || !current || current.reading || current.url) return;
    current.reading = true;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        // Native reads cannot be interrupted; aborted scopes discard their result.
        const file = await loadLocalArtifact(path, "document", tabId, undefined, current.controller.signal);
        if (current.controller.signal.aborted) return;
        if (file.media_type !== "application/pdf" || !file.data.startsWith("data:application/pdf;base64,")) {
          throw new Error(t("PDF preview is unavailable."));
        }
        const response = await fetch(file.data, { signal: current.controller.signal });
        const blob = await response.blob();
        if (current.controller.signal.aborted) return;
        current.url = URL.createObjectURL(blob);
        setUrl(current.url);
      } catch (failure) {
        if (!current.controller.signal.aborted) setError(failure instanceof Error ? failure.message : t("PDF preview is unavailable."));
      } finally {
        current.reading = false;
        if (!current.controller.signal.aborted) {
          setLoading(false);
          setRequested(false);
        }
      }
    })();
  }, [requested, canShow, path, tabId]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return { info, url, loading, error, canShow, viewerAvailable, show, retry };
}
