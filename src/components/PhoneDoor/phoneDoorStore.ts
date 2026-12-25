import { useSyncExternalStore } from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { buildPhonePairingUrl, type PairingCodeRecord } from "./phoneDoorModel";

export interface ConnectedPhoneEvent {
  phoneId: string;
  deviceName: string;
  codeId: string;
  atMs: number;
}

export interface PhoneDoorSnapshot {
  status: "idle" | "loading" | "ready" | "expired" | "error";
  active: PairingCodeRecord | null;
  connected: ConnectedPhoneEvent | null;
}

interface CreateCodeResponse {
  code_id: string;
  code: string;
  expires_in_secs: number;
  machine_name?: string;
  addresses?: string[];
}

interface PairedEventPayload {
  code_id: string;
  phone_id: string;
  device_name: string;
}

const listeners = new Set<() => void>();
const consumers = new Set<symbol>();

let snapshot: PhoneDoorSnapshot = { status: "idle", active: null, connected: null };
let mintGeneration = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
let eventUnlisten: UnlistenFn | null = null;
let eventListening = false;

function emit() {
  for (const listener of listeners) listener();
}

function setSnapshot(next: PhoneDoorSnapshot) {
  snapshot = next;
  emit();
}

function clearExpiryTimer() {
  if (expiryTimer !== null) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

function ensureEventListener() {
  if (eventListening) return;
  eventListening = true;
  void listen<PairedEventPayload>("mobile-phone-paired", (event) => {
    if (consumers.size === 0) return;
    const payload = event.payload;
    if (!payload?.device_name) return;
    if (snapshot.active && payload.code_id && snapshot.active.codeId !== payload.code_id) return;
    clearExpiryTimer();
    setSnapshot({
      status: "ready",
      active: null,
      connected: {
        phoneId: payload.phone_id,
        deviceName: payload.device_name,
        codeId: payload.code_id,
        atMs: Date.now(),
      },
    });
  }).then((unlisten) => {
    if (consumers.size === 0) {
      eventListening = false;
      unlisten();
    } else {
      eventUnlisten = unlisten;
    }
  }).catch(() => {
    eventListening = false;
  });
}

function stopEventListener() {
  eventListening = false;
  const unlisten = eventUnlisten;
  eventUnlisten = null;
  unlisten?.();
}

function cancelOnServer(codeId: string) {
  void invoke("mobile_pair_cancel_code", { codeId }).catch(() => {});
}

async function mintCode(fallbackAddresses?: readonly string[], fallbackMachineName?: string) {
  const gen = ++mintGeneration;
  clearExpiryTimer();
  const previous = snapshot.active;
  if (previous && snapshot.status === "ready") {
    cancelOnServer(previous.codeId);
  }
  setSnapshot({ status: "loading", active: null, connected: null });
  try {
    const response = await invoke<CreateCodeResponse>("mobile_pair_create_code");
    if (gen !== mintGeneration || consumers.size === 0) {
      if (response?.code_id) cancelOnServer(response.code_id);
      return;
    }
    const addresses = (response.addresses && response.addresses.length > 0)
      ? response.addresses
      : (fallbackAddresses ? [...fallbackAddresses] : []);
    const machineName = response.machine_name?.trim() || fallbackMachineName?.trim() || "";
    const url = buildPhonePairingUrl({
      machineName,
      code: response.code,
      addresses,
    });
    const ttlMs = Math.max(1_000, (response.expires_in_secs || 300) * 1_000);
    const record: PairingCodeRecord = {
      codeId: response.code_id,
      code: response.code,
      url,
      expiresAtMs: Date.now() + ttlMs,
      machineName,
      addresses,
    };
    setSnapshot({ status: "ready", active: record, connected: null });
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (gen !== mintGeneration) return;
      if (snapshot.active?.codeId === record.codeId && !snapshot.connected) {
        setSnapshot({ status: "expired", active: record, connected: null });
      }
    }, ttlMs);
  } catch {
    if (gen !== mintGeneration || consumers.size === 0) return;
    setSnapshot({ status: "error", active: null, connected: null });
  }
}

export function acquirePhoneDoor(
  token: symbol,
  fallbackAddresses?: readonly string[],
  fallbackMachineName?: string,
) {
  consumers.add(token);
  ensureEventListener();
  if (snapshot.status === "idle") {
    void mintCode(fallbackAddresses, fallbackMachineName);
  }
}

export function releasePhoneDoor(token: symbol) {
  if (!consumers.delete(token)) return;
  if (consumers.size > 0) return;
  mintGeneration++;
  clearExpiryTimer();
  stopEventListener();
  const active = snapshot.active;
  if (active && snapshot.status === "ready") {
    cancelOnServer(active.codeId);
  }
  setSnapshot({ status: "idle", active: null, connected: null });
}

export function renewPhoneDoorCode(
  fallbackAddresses?: readonly string[],
  fallbackMachineName?: string,
) {
  if (consumers.size === 0) return;
  void mintCode(fallbackAddresses, fallbackMachineName);
}

export function subscribePhoneDoor(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPhoneDoorSnapshot(): PhoneDoorSnapshot {
  return snapshot;
}

export function usePhoneDoorSnapshot(): PhoneDoorSnapshot {
  return useSyncExternalStore(subscribePhoneDoor, getPhoneDoorSnapshot, getPhoneDoorSnapshot);
}

export function resetPhoneDoorStoreForTest() {
  consumers.clear();
  mintGeneration++;
  clearExpiryTimer();
  stopEventListener();
  snapshot = { status: "idle", active: null, connected: null };
  emit();
}
