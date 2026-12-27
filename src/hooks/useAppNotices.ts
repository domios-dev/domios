import { useEffect } from "react";
import { useMultiplexer } from "../store/multiplexer/hooks";
import { connectNoticeToasts, publishNotice } from "../lib/notices";
import { checkBuildMismatch, installBuildDriftTriggers, onMismatch, type BuildMismatch } from "../lib/buildMismatchGuard";
import { reloadInterface } from "../lib/serviceWorkerRegistration";
import { describeError } from "../lib/describeError";
import { acceptFrontendUpdate, frontendUpdateOffer, subscribeFrontendUpdateOffer } from "../lib/frontendUpdate/browser";
import { GATEWAY_STATE_EVENT, IS_WEB } from "../lib/webApi";
import { usePwaSetup } from "./usePwaSetup";
import { t } from "../i18n";

function mismatchDetails(mismatch: BuildMismatch) {
  return mismatch.reason === "api"
    ? t("Interface API range: {min}–{max}; daemon API: {api}", {
      min: mismatch.minApiVersion,
      max: mismatch.maxApiVersion,
      api: mismatch.apiVersion ?? t("unknown"),
    })
    : t("Interface build: {frontend}; daemon build: {backend}", {
      frontend: mismatch.frontendHash,
      backend: mismatch.backendHash,
    });
}

function copyDetails(raw: string) {
  return { label: t("Copy details"), run: async () => {
    try { await navigator.clipboard.writeText(raw); }
    catch { publishNotice({ kind: "toast", severity: "Warning", title: t("Copy details unavailable"), detail: raw }); }
  } };
}

async function reload(mismatch: BuildMismatch) {
  try { await reloadInterface(mismatch.backendHash); }
  catch (error) {
    const description = describeError(error, { operation: "reloading the interface" });
    publishNotice({ kind: "toast", severity: "Error", id: "interface-reload-failure", title: description.title, detail: description.cause,
      actions: [copyDetails(description.raw), { label: t("Retry"), run: () => reload(mismatch) }],
    });
  }
}

export function useAppNotices() {
  const { upsertToast, dismissToast } = useMultiplexer();
  useEffect(() => connectNoticeToasts(upsertToast), [upsertToast]);
  usePwaSetup();

  useEffect(() => {
    let active = true;
    let lastMismatch: string | null = null;
    const showMismatch = (mismatch: BuildMismatch | null) => {
      if (!active) return;
      if (!mismatch) { lastMismatch = null; dismissToast("interface-build-mismatch"); return; }
      const key = JSON.stringify(mismatch);
      if (key === lastMismatch) return;
      lastMismatch = key;
      publishNotice({ kind: "toast", severity: "Warning", id: "interface-build-mismatch", title: t("Interface update"), detail: mismatchDetails(mismatch),
        actions: [{ label: t("Reload interface"), run: () => reload(mismatch) }, copyDetails(mismatchDetails(mismatch))],
      });
    };
    const unlisten = onMismatch(showMismatch);
    const uninstall = installBuildDriftTriggers();
    void checkBuildMismatch().then(showMismatch).catch(() => {});
    return () => { active = false; unlisten(); uninstall(); };
  }, [dismissToast]);

  useEffect(() => {
    let release: string | null = null;
    const update = () => {
      const offer = frontendUpdateOffer();
      if (!offer) { release = null; dismissToast("interface-update-available"); return; }
      if (release === offer.releaseId) return;
      release = offer.releaseId;
      publishNotice({ kind: "toast", severity: "Info", id: "interface-update-available", title: t("Interface update available"), detail: t("Version {version} is ready.", { version: offer.version }),
        actions: [{ label: t("Update"), run: acceptFrontendUpdate }],
      });
    };
    update();
    return subscribeFrontendUpdateOffer(update);
  }, [dismissToast]);

  useEffect(() => {
    if (!IS_WEB) return;
    let hydrated = false;
    const update = () => {
      if (navigator.onLine) { dismissToast("offline"); return; }
      publishNotice({ kind: "toast", severity: "Warning", id: "offline", title: t("Offline"), detail: hydrated ? t("Showing last saved state.") : t("Live data is unavailable.") });
    };
    const onHydrated = () => { hydrated = true; update(); };
    const onReconciled = () => { hydrated = false; update(); };
    const gateway = (event: Event) => {
      if ((event as CustomEvent<{ available: boolean }>).detail.available) { dismissToast("gateway-unavailable"); return; }
      publishNotice({ kind: "toast", severity: "Warning", id: "gateway-unavailable", title: t("Browser gateway unavailable"), detail: t("The current view is preserved. Live data and peer switching are paused.") });
    };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    window.addEventListener("codeterm-cache-hydrated", onHydrated);
    window.addEventListener("codeterm-cache-reconciled", onReconciled);
    window.addEventListener(GATEWAY_STATE_EVENT, gateway);
    update();
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      window.removeEventListener("codeterm-cache-hydrated", onHydrated);
      window.removeEventListener("codeterm-cache-reconciled", onReconciled);
      window.removeEventListener(GATEWAY_STATE_EVENT, gateway);
    };
  }, [dismissToast]);
}
