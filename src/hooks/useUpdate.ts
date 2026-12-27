import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DEV_BUILD } from "../lib/devBuild";
import { updatePresentation, updateStatusForPhase } from "../lib/updatePresentation";
import { listen } from "../lib/bridge";
import { useConfig } from "./useConfig";
import { checkForUpdate, getUpdateStatus, installAppUpdate, requestUpdateChannel } from "./updateTransport";
import { t } from "../i18n";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "applying"
  | "restarting"
  | "error";

export type UpdatePhase = import("../../gen/UpdatePhase").UpdatePhase;

export type UpdateChannel = import("../../gen/Channel").Channel;

export type UpdateInfo = Pick<import("../../gen/UpdateInfo").UpdateInfo, "current_version" | "latest_version" | "update_available"> & Partial<Omit<import("../../gen/UpdateInfo").UpdateInfo, "current_version" | "latest_version" | "update_available">>;

type InstallResponseWire = import("../../gen/InstallResponse").InstallResponse;
export type InstallResponse = Omit<InstallResponseWire, "status"> & { status: Exclude<InstallResponseWire["status"], "scheduled"> };

function normalizeInstallStatus(status: InstallResponseWire["status"]): InstallResponse["status"] {
  switch (status) {
    case "scheduled": return "updating";
    case "updating":
    case "up_to_date":
    case "command":
    case "browser_opened":
    case "already_in_flight": return status;
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled install status: ${unhandled}`);
    }
  }
}

export function normalizeInstallResponse(v: unknown): InstallResponse {
  if (typeof v !== "object" || v === null) throw new Error("Malformed install response");
  const o = v as Record<string, unknown>;
  const status = o.status === "no_update" ? "up_to_date" : o.status;
  if (
    status !== "updating" &&
    status !== "up_to_date" &&
    status !== "command" &&
    status !== "browser_opened" &&
    status !== "already_in_flight" &&
    status !== "scheduled"
  ) {
    throw new Error(typeof o.message === "string" ? o.message : `Update refused: ${String(status)}`);
  }
  return {
    status: normalizeInstallStatus(status),
    message: typeof o.message === "string" ? o.message : undefined,
    version: typeof o.version === "string" ? o.version : undefined,
  };
}

export interface UpdateFailureBoundary {
  frontendRevision: number;
  nativeRevision: string | null;
}

type RuntimeStatus = import("../../gen/RuntimeStatus").RuntimeStatus;

interface UpdateContextValue {
  status: UpdateStatus;
  phase: UpdatePhase;
  info: UpdateInfo | null;
  currentVersion: string | null;
  latestVersion: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  channel: UpdateChannel | null;
  channelSupported: boolean;
  progress: number;
  downloadedBytes: number;
  downloadTotalBytes: number | null;
  toastOpen: boolean;
  blocking: boolean;
  installing: boolean;
  nativeStatusObserved: boolean;
  setChannel: (next: UpdateChannel) => Promise<void>;
  captureFailureBoundary: () => UpdateFailureBoundary;
  refresh: (force?: boolean, opts?: { silent?: boolean; retirementBoundary?: UpdateFailureBoundary }) => Promise<void>;
  applyUpdate: (opts?: { failureSurface?: "inline" | "toast"; retry?: boolean }) => Promise<InstallResponse | null>;
  dismissUpdateToast: () => void;
  error: string | null;
}

const UpdateContext = createContext<UpdateContextValue | null>(null);

function isUpdateInfo(v: unknown): v is UpdateInfo {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.current_version === "string" &&
    typeof o.latest_version === "string" &&
    typeof o.update_available === "boolean"
  );
}

function isUpdateChannel(v: unknown): v is UpdateChannel {
  return v === "stable" || v === "rc" || v === "nightly";
}

function isChannelResponse(v: unknown): v is { channel: UpdateChannel } {
  if (typeof v !== "object" || v === null) return false;
  return isUpdateChannel((v as { channel?: unknown }).channel);
}

function isUpdatePhase(v: unknown): v is UpdatePhase {
  return (
    v === "idle" ||
    v === "checking" ||
    v === "downloading" ||
    v === "applying" ||
    v === "success" ||
    v === "error"
  );
}

function isActiveUpdatePhase(phase: UpdatePhase): boolean {
  return phase === "checking" || phase === "downloading" || phase === "applying" || phase === "success";
}

export function observeInstallPhase(
  phase: UpdatePhase,
  activePhaseObserved: boolean,
  installCallReturned: boolean,
): { activePhaseObserved: boolean; finished: boolean; keepVisible: boolean } {
  const nextActivePhaseObserved = activePhaseObserved || isActiveUpdatePhase(phase);
  const finished = phase === "idle" && (nextActivePhaseObserved || installCallReturned);
  return {
    activePhaseObserved: nextActivePhaseObserved,
    finished,
    keepVisible: phase === "idle" && !finished,
  };
}

function nullableString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function nullableNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function numberOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function isRuntimeStatus(v: unknown): v is RuntimeStatus {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return isUpdatePhase(o.phase) && typeof o.current_version === "string";
}

function normalizeRuntimeStatus(v: RuntimeStatus): RuntimeStatus {
  return {
    phase: v.phase,
    check_path: nullableString(v.check_path),
    last_error: nullableString(v.last_error),
    error_revision: nullableString(v.error_revision),
    channel: isUpdateChannel(v.channel) ? v.channel : "stable",
    install_method: typeof v.install_method === "string" ? v.install_method : "unknown",
    current_version: v.current_version,
    latest_known: nullableString(v.latest_known),
    update_available: v.update_available === true,
    phase_age_secs: nullableNumber(v.phase_age_secs),
    downloaded_bytes: numberOrZero(v.downloaded_bytes),
    download_total_bytes: nullableNumber(v.download_total_bytes),
    download_progress: nullableNumber(v.download_progress),
  };
}

function progressForRuntime(next: RuntimeStatus, previous: number): number {
  const age = next.phase_age_secs ?? 0;
  switch (next.phase) {
    case "checking":
      return Math.max(previous, Math.min(18, 8 + age * 2.5));
    case "downloading": {
      if (next.download_total_bytes && next.download_total_bytes > 0) {
        const ratio = Math.min(1, next.downloaded_bytes / next.download_total_bytes);
        return Math.max(previous, Math.round(18 + ratio * 62));
      }
      return Math.max(previous, Math.min(78, previous + 3));
    }
    case "applying":
      return Math.max(previous, Math.min(94, 82 + age * 2));
    case "success":
      return 100;
    case "idle":
      return 0;
    case "error":
      return previous;
  }
}

export function UpdateProvider({ children }: { children: ReactNode }) {
  const { config } = useConfig();
  const api = config.api;
  const apiRef = useRef(api);
  apiRef.current = api;

  const [status, setStatus] = useState<UpdateStatus>("idle");
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [runningVersion, setRunningVersion] = useState<string | null>(null);
  const [channel, setChannelState] = useState<UpdateChannel | null>(null);
  const channelRef = useRef<UpdateChannel | null>(null);
  channelRef.current = channel;
  const [channelSupported, setChannelSupported] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [nativeStatusObserved, setNativeStatusObserved] = useState(false);
  const [toastOpen, setToastOpen] = useState(false);
  const [progress, setProgress] = useState(0);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [downloadTotalBytes, setDownloadTotalBytes] = useState<number | null>(null);
  const installingRef = useRef(false);
  const userInstallRef = useRef(false);
  const activeInstallPhaseRef = useRef(false);
  const installCallReturnedRef = useRef(false);
  const installFailureRef = useRef(false);
  const installErrorRevisionRef = useRef(0);
  const nativeErrorRevisionRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  const checkRevisionRef = useRef(0);
  const lastInfoRef = useRef<UpdateInfo | null>(null);
  const captureFailureBoundary = useCallback((): UpdateFailureBoundary => ({
    frontendRevision: installErrorRevisionRef.current,
    nativeRevision: nativeErrorRevisionRef.current,
  }), []);

  useEffect(() => {
    installingRef.current = installing;
  }, [installing]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; checkRevisionRef.current++; };
  }, []);

  const handleInfo = useCallback((next: UpdateInfo) => {
    checkRevisionRef.current++;
    lastInfoRef.current = next;
    setInfo(next);
    if (installingRef.current || installFailureRef.current) return;
    setStatus(next.update_available ? "available" : "up-to-date");
  }, []);

  const refresh = useCallback(
    async (force = false, opts?: { silent?: boolean; retirementBoundary?: UpdateFailureBoundary }): Promise<void> => {
      if (installingRef.current) return;
      const checkRevision = ++checkRevisionRef.current;
      const silent = opts?.silent ?? false;
      if (!installFailureRef.current) {
        if (!silent) setStatus("checking");
        setError(null);
      }
      const boundary = opts?.retirementBoundary ?? captureFailureBoundary();
      try {
        const data: unknown = await checkForUpdate(force, channelRef.current ?? undefined, boundary.nativeRevision);
        if (!mountedRef.current || checkRevision !== checkRevisionRef.current) return;
        if (!isUpdateInfo(data)) throw new Error("Malformed update info");
        if (force && !data.update_available && installFailureRef.current
          && boundary.frontendRevision === installErrorRevisionRef.current && !installingRef.current) {
          installFailureRef.current = false;
          setError(null);
          setPhase("idle");
          setToastOpen(false);
        }
        handleInfo(data);
      } catch (e) {
        if (!mountedRef.current || checkRevision !== checkRevisionRef.current) return;
        if (DEV_BUILD) console.debug("Update check failed", e);
        if (installFailureRef.current || silent) return;
        // A failed check is no update: the status returns to what was last known.
        const known = lastInfoRef.current;
        setStatus(known ? (known.update_available ? "available" : "up-to-date") : "idle");
      }
    },
    [captureFailureBoundary, handleInfo],
  );

  const fetchChannel = useCallback(async (): Promise<void> => {
    const a = apiRef.current;
    try {
      const res = await requestUpdateChannel(a);
      if (res.status === 404) {
        setChannelSupported(false);
        return;
      }
      if (!res.ok) return;
      const data: unknown = await res.json();
      if (isChannelResponse(data)) setChannelState(data.channel);
    } catch {
      setChannelSupported(false);
    }
  }, []);

  const setChannel = useCallback(
    async (next: UpdateChannel): Promise<void> => {
      const a = apiRef.current;
      const prev = channel;
      setChannelState(next);
      try {
        const res = await requestUpdateChannel(a, next);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await refresh(true);
      } catch (e) {
        setChannelState(prev);
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [channel, refresh],
  );

  const applyRuntimeStatus = useCallback(
    (raw: RuntimeStatus, opts?: { adopt?: boolean }) => {
      const next = normalizeRuntimeStatus(raw);
      const previousNativeRevision = nativeErrorRevisionRef.current;
      nativeErrorRevisionRef.current = next.error_revision;
      setNativeStatusObserved(true);
      setRunningVersion(next.current_version);
      if (next.phase === "idle" && installFailureRef.current) return;
      const observation = observeInstallPhase(
        next.phase,
        activeInstallPhaseRef.current,
        installCallReturnedRef.current,
      );
      activeInstallPhaseRef.current = observation.activePhaseObserved;
      const shouldAdopt =
        opts?.adopt === true &&
        (next.phase === "downloading" || next.phase === "applying" || next.phase === "success");
      const nextInstalling = installingRef.current || shouldAdopt;

      if (shouldAdopt) {
        installFailureRef.current = false;
        if (!installingRef.current) setToastOpen(true);
        installingRef.current = true;
      }

      if (observation.keepVisible && installingRef.current) {
        setStatus("checking");
        setProgress((prev) => Math.max(prev, 8));
        return;
      }

      setPhase(next.phase);
      setDownloadedBytes(next.downloaded_bytes);
      setDownloadTotalBytes(next.download_total_bytes);

      if (next.latest_known) {
        setInfo((prev) => ({
          current_version: prev?.current_version ?? next.current_version,
          latest_version: next.latest_known ?? prev?.latest_version ?? next.current_version,
          update_available: next.update_available,
          release_url: prev?.release_url,
          release_notes: prev?.release_notes,
          download_url: prev?.download_url,
          published_at: prev?.published_at,
        }));
      }

      if (shouldAdopt) {
        setInstalling(true);
      }

      if (next.phase === "error") {
        const message = next.last_error || t("Update failed");
        if (next.error_revision === null || next.error_revision !== previousNativeRevision || !installFailureRef.current) {
          installErrorRevisionRef.current += 1;
        }
        installFailureRef.current = true;
        installingRef.current = false;
        activeInstallPhaseRef.current = false;
        installCallReturnedRef.current = true;
        setError(message);
        setStatus("error");
        setInstalling(false);
        setToastOpen(userInstallRef.current || opts?.adopt === true);
        userInstallRef.current = false;
        return;
      }

      setError(null);
      setProgress((prev) => progressForRuntime(next, prev));

      const runtimeStatus = updateStatusForPhase(next.phase, nextInstalling);
      if (runtimeStatus) {
        setStatus(runtimeStatus);
        return;
      }

      if (next.phase === "idle" && installingRef.current && observation.finished) {
        installingRef.current = false;
        userInstallRef.current = false;
        activeInstallPhaseRef.current = false;
        installCallReturnedRef.current = false;
        setInstalling(false);
        setToastOpen(false);
        setProgress(0);
        setStatus(next.update_available ? "available" : "up-to-date");
      }
    },
    [],
  );

  const fetchRuntimeStatus = useCallback(
    async (opts?: { adopt?: boolean }): Promise<RuntimeStatus | null> => {
      const data: unknown = await getUpdateStatus();
      if (!isRuntimeStatus(data)) throw new Error("Malformed update status");
      applyRuntimeStatus(data, opts);
      return normalizeRuntimeStatus(data);
    },
    [applyRuntimeStatus],
  );

  const applyUpdate = useCallback(async (opts?: { failureSurface?: "inline" | "toast"; retry?: boolean }): Promise<InstallResponse | null> => {
    if (installingRef.current) return { status: "already_in_flight" };
    checkRevisionRef.current++;
    installingRef.current = true;
    setNativeStatusObserved(false);
    userInstallRef.current = opts?.failureSurface !== "inline";
    activeInstallPhaseRef.current = false;
    installCallReturnedRef.current = false;
    installFailureRef.current = false;
    setInstalling(true);
    setToastOpen(true);
    setStatus("checking");
    setPhase("checking");
    setProgress((prev) => Math.max(prev, 8));
    setError(null);
    try {
      const response = normalizeInstallResponse(await installAppUpdate(channelRef.current ?? undefined, opts?.retry));
      if (response.status === "already_in_flight") throw new Error(response.message ?? "An update is already being applied.");
      installCallReturnedRef.current = true;
      await fetchRuntimeStatus();
      return response;
    } catch (e) {
      installErrorRevisionRef.current += 1;
      installFailureRef.current = true;
      installingRef.current = false;
      activeInstallPhaseRef.current = false;
      installCallReturnedRef.current = true;
      setToastOpen(userInstallRef.current);
      userInstallRef.current = false;
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
      setPhase("error");
      setInstalling(false);
      return null;
    }
  }, [fetchRuntimeStatus]);

  const dismissUpdateToast = useCallback(() => {
    if (status === "applying" || status === "restarting") return;
    setToastOpen(false);
  }, [status]);

  useEffect(() => {
    void refresh(false, { silent: true });
    void fetchChannel();
  }, [fetchChannel, fetchRuntimeStatus, refresh]);

  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | null = null;
    void listen<unknown>("update-status-changed", event => {
      if (!cancelled && isRuntimeStatus(event.payload)) applyRuntimeStatus(event.payload, { adopt: true });
    }).then(unlisten => {
      if (cancelled) unlisten();
      else {
        stop = unlisten;
        void fetchRuntimeStatus({ adopt: true }).catch(() => {});
      }
    }).catch(() => {});
    return () => { cancelled = true; stop?.(); };
  }, [applyRuntimeStatus, fetchRuntimeStatus]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    listen<unknown>("update-available", (event) => {
      if (cancelled) return;
      if (isUpdateInfo(event.payload)) handleInfo(event.payload);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [handleInfo]);

  const blocking = updatePresentation(status, installing, info?.latest_version ?? null).blocking;

  const value = useMemo<UpdateContextValue>(
    () => ({
      status,
      phase,
      info,
      currentVersion: info?.current_version ?? runningVersion,
      latestVersion: info?.latest_version ?? null,
      releaseNotes: info?.release_notes ?? null,
      releaseUrl: info?.release_url ?? null,
      channel,
      channelSupported,
      progress,
      downloadedBytes,
      downloadTotalBytes,
      toastOpen,
      blocking,
      installing,
      nativeStatusObserved,
      setChannel,
      captureFailureBoundary,
      refresh,
      applyUpdate,
      dismissUpdateToast,
      error,
    }),
    [
      applyUpdate,
      captureFailureBoundary,
      blocking,
      channel,
      channelSupported,
      dismissUpdateToast,
      downloadedBytes,
      downloadTotalBytes,
      error,
      info,
      installing,
      nativeStatusObserved,
      phase,
      progress,
      refresh,
      runningVersion,
      setChannel,
      status,
      toastOpen,
    ],
  );

  return createElement(UpdateContext.Provider, { value }, children);
}

export function useUpdate() {
  const ctx = useContext(UpdateContext);
  if (!ctx) throw new Error("useUpdate must be used within UpdateProvider");
  return ctx;
}
