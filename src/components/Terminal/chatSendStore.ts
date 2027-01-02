import { useCallback, useEffect, useSyncExternalStore } from "react";
import { ChatStateWriter, recordChatStateWrite } from "../../lib/chatStateJournal";
import type { ChatSend, NormalizedChatMessage, SendEcho } from "@codeterm/chat-core";
import { applyDeliveryStatus, canAutoResend, canRetryChatSend, canDeleteChatSend, canDismissSettledChatSend, chatSendFailureReason, deliveryState, reconcileDeliveryStatusesModel, reconcileAdmissionEvidence, unownedHeldSends, type AdmissionEvidence, type DeliveryDraft, type DeliverySend, type DurableTokenProof } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";
import { authoredCause } from "../../lib/describeError";
import { formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";
import { ZERO_WRITE_REFUSAL_CODE } from "./chatZeroWriteRefusal";
import { sameDeliveryStatus } from "./chatDeliveryModel";
import { applyQueuedSendEdit, EMPTY_QUEUE, sameComposerQueue, type ComposerSendQueue, type QueuedSendEdit, type QueuedSendKey } from "./composerQueueModel";
import {
  createChatSendRepository,
  type ChatSendRepositoryPort,
} from "./chatSendRepository";
import {
  chatSendRetention,
  chatSendDismissalIdentity,
  chatSendDismissalMatchesIdentity,
  decodeChatSend,
  encodeChatSendDismissalMarker,
  isSettledSendExpired,
  MAX_SETTLED_SENDS_PER_TAB,
  mergeChatSendRecord,
  mergeChatSendDismissalMarker,
  retainChatSends,
  sameChatSendDismissalMarker,
  sameDurableSend,
  stampSettledSends,
  type ChatSendDismissalIdentity,
  type ChatSendDismissalMarker,
  type ChatSendDurableRecord,
} from "./chatSendDurableModel";

const MAX_SENDS_PER_TAB = MAX_SETTLED_SENDS_PER_TAB;
const MAX_CACHED_TABS = 32;
const MAX_RECENT_DISMISSALS = 64;
const EMPTY: readonly DeliverySend[] = [];
const EMPTY_DISMISSALS: readonly ChatSendDismissalMarker[] = [];
export type ChatSendHydrationState = "pending" | "ready" | "error";
export interface ChatSendSnapshot {
  sends: readonly DeliverySend[];
  hydration: ChatSendHydrationState;
  reconciled: boolean;
  dismissalRevision: number;
  /** Held on the host with no local record, once this window's ledger has loaded. */
  unownedHeld: number;
  hostStatuses: ReadonlyMap<string, ChatSendStatus>;
  queue: ComposerSendQueue;
}
export type HostSendEvidence =
  | { kind: "status"; status: ChatSendStatus }
  | { kind: "reconcile_statuses"; statuses: readonly ChatSendStatus[]; readSeq?: number }
  | { kind: "queue"; queue: ComposerSendQueue; readSeq?: number };

/** The ledger stays in memory for synchronous React reads; IndexedDB is record persistence only. */
const sendsByTab = new Map<string, readonly DeliverySend[]>();
const listeners = new Map<string, Set<() => void>>();
const cachedTabs = new Map<string, true>();
const hydrationStates = new Map<string, ChatSendHydrationState>();
const initialReconcileCompleteByTab = new Map<string, boolean>();
const tabReconcileGenerations = new Map<string, number>();
let reconcileEpoch = 0;
const hydrationTasks = new Map<string, Promise<void>>();
const hydrationGenerations = new Map<string, number>();
const hydrationRemovedIds = new Map<string, Set<string>>();
const snapshotsByTab = new Map<string, ChatSendSnapshot>();
const hostStatusesByTab = new Map<string, ReadonlyMap<string, ChatSendStatus>>();
const EMPTY_HOST_STATUSES: ReadonlyMap<string, ChatSendStatus> = new Map();
const queuesByTab = new Map<string, ComposerSendQueue>();
const dismissalMarkersByTab = new Map<string, Map<string, ChatSendDismissalMarker>>();
const dismissalLookupByTab = new Map<string, ChatSendDismissalLookup>();
const dismissalRevisionByTab = new Map<string, number>();
const prewriteAuthRefusalListeners = new Map<string, Set<(status: ChatSendStatus) => void>>();
const hostEvidenceListeners = new Map<string, Set<(evidence: HostSendEvidence) => void>>();
const memoryResetListeners = new Set<() => void>();
let hostReadSeq = 0;
const deleting = new Set<string>();
const deletionKey = (tabId: string, id: string) => JSON.stringify([tabId, id]);
const repository = createChatSendRepository();
let activeRepository: ChatSendRepositoryPort = repository;
let unsubscribeRepository = activeRepository.subscribe(onRepositoryChange);
let nowMs: () => number = Date.now;

interface DismissalLookupResult {
  state: "pending" | "ready" | "error";
  markers: readonly ChatSendDismissalMarker[];
  task?: Promise<void>;
}

interface ChatSendDismissalLookup {
  rows: WeakMap<NormalizedChatMessage, DismissalLookupResult>;
  result: readonly ChatSendDismissalMarker[];
}

function notify(tabId: string): void {
  for (const listener of listeners.get(tabId) ?? []) listener();
}

function notifyIfLoadedSnapshotChanged(tabId: string): void {
  const snapshot = snapshotsByTab.get(tabId);
  if (snapshot && (snapshot.sends !== (sendsByTab.get(tabId) ?? EMPTY)
    || snapshot.hydration !== (hydrationStates.get(tabId) ?? "pending")
    || snapshot.reconciled !== (initialReconcileCompleteByTab.get(tabId) === true)
    || snapshot.dismissalRevision !== (dismissalRevisionByTab.get(tabId) ?? 0)
    || snapshot.hostStatuses !== readHostChatSendStatuses(tabId)
    || snapshot.queue !== (queuesByTab.get(tabId) ?? EMPTY_QUEUE)
    || snapshot.unownedHeld !== unownedHeldCount(tabId))) notify(tabId);
}

function unownedHeldCount(tabId: string): number {
  if ((hydrationStates.get(tabId) ?? "pending") === "pending") return 0;
  const statuses = hostStatusesByTab.get(tabId);
  if (!statuses) return 0;
  const queue = queuesByTab.get(tabId) ?? EMPTY_QUEUE;
  const shown = new Set([...queue.claimed, ...queue.items.map(item => item.sendId)]);
  return unownedHeldSends(sendsByTab.get(tabId) ?? EMPTY, [...statuses.values()].filter(status => !shown.has(status.send_id)));
}

function setTab(tabId: string, next: readonly DeliverySend[]): void {
  touchTab(tabId);
  if (next.length === 0) sendsByTab.delete(tabId);
  else {
    sendsByTab.delete(tabId);
    sendsByTab.set(tabId, next);
  }
}

function touchTab(tabId: string): void {
  cachedTabs.delete(tabId);
  cachedTabs.set(tabId, true);
}

function rememberDismissalMarker(tabId: string, marker: ChatSendDismissalMarker): boolean {
  let markers = dismissalMarkersByTab.get(tabId);
  if (!markers) dismissalMarkersByTab.set(tabId, (markers = new Map()));
  const prior = markers.get(marker.sendId);
  const merged = mergeChatSendDismissalMarker(prior, marker);
  if (prior && sameChatSendDismissalMarker(prior, merged)) return false;
  markers.delete(marker.sendId);
  markers.set(marker.sendId, merged);
  while (markers.size > MAX_RECENT_DISMISSALS) {
    const oldest = markers.keys().next().value;
    if (oldest == null) break;
    markers.delete(oldest);
  }
  dismissalRevisionByTab.set(tabId, (dismissalRevisionByTab.get(tabId) ?? 0) + 1);
  return true;
}

function rememberDismissedSends(tabId: string, sends: readonly DeliverySend[]): void {
  for (const send of sends) {
    if (send.dismissed) rememberDismissalMarker(tabId, encodeChatSendDismissalMarker(tabId, send));
  }
}

function bumpTabReconcileGeneration(tabId: string): void {
  tabReconcileGenerations.set(tabId, (tabReconcileGenerations.get(tabId) ?? 0) + 1);
}

function evictTab(tabId: string): void {
  cachedTabs.delete(tabId);
  sendsByTab.delete(tabId);
  hydrationStates.delete(tabId);
  initialReconcileCompleteByTab.delete(tabId);
  bumpTabReconcileGeneration(tabId);
  hydrationRemovedIds.delete(tabId);
  snapshotsByTab.delete(tabId);
  hostStatusesByTab.delete(tabId);
  queuesByTab.delete(tabId);
  dismissalMarkersByTab.delete(tabId);
  dismissalLookupByTab.delete(tabId);
  dismissalRevisionByTab.delete(tabId);
  hydrationGenerations.delete(tabId);
}

function trimCachedTabs(): void {
  const inactive = [...cachedTabs.keys()].filter((tabId) => !listeners.has(tabId) && !hydrationTasks.has(tabId));
  while (inactive.length > MAX_CACHED_TABS) {
    const tabId = inactive.shift();
    if (tabId) evictTab(tabId);
  }
}

function ensureTabHydrated(tabId: string): Promise<void> {
  touchTab(tabId);
  if (hydrationStates.get(tabId) === "ready" || hydrationStates.get(tabId) === "error") return Promise.resolve();
  const existingTask = hydrationTasks.get(tabId);
  if (existingTask) return existingTask;
  const generation = (hydrationGenerations.get(tabId) ?? 0) + 1;
  hydrationGenerations.set(tabId, generation);
  const baseline = new Map((sendsByTab.get(tabId) ?? EMPTY).map((send) => [send.id, send]));
  hydrationStates.set(tabId, "pending");
  hydrationRemovedIds.set(tabId, new Set());
  notifyIfLoadedSnapshotChanged(tabId);
  const task = activeRepository.hydrateTab(tabId).then(({ records, state }) => {
    if (hydrationGenerations.get(tabId) !== generation) return;
    let current = [...(sendsByTab.get(tabId) ?? EMPTY)];
    const byId = new Map(current.map((send) => [send.id, send]));
    const removedIds = hydrationRemovedIds.get(tabId);
    const rows = new Map(records.map((record) => [record.sendId, record]));
    const persistedOrder: string[] = [];
    for (const [sendId, record] of rows) {
      const before = baseline.get(sendId);
      const after = byId.get(sendId);
      if (record.deleted) {
        if (!after || after === before) byId.delete(sendId);
        continue;
      }
      if (!after && removedIds?.has(sendId)) continue;
      const persisted = decodeChatSend(record);
      if (!persisted) continue;
      persistedOrder.push(sendId);
      const merged = after ? mergeChatSendRecord(persisted, before, after) : { ...persisted, restored: true };
      byId.set(sendId, merged);
    }
    const orderedIds = new Set(persistedOrder);
    const next = [
      ...persistedOrder.flatMap((sendId) => {
        const send = byId.get(sendId);
        return send ? [send] : [];
      }),
      ...[...byId.values()].filter((send) => !orderedIds.has(send.id)),
    ];
    const knownHostStatuses = hostStatusesByTab.get(tabId);
    const hydrated = knownHostStatuses?.size
      ? next.map((send) => {
          let updated = send;
          for (const status of knownHostStatuses.values()) updated = applyDeliveryStatus(updated, status);
          return updated;
        })
      : next;
    const currentNow = nowMs();
    const upgraded = hydrated.some((send, index) => send !== next[index]);
    const settled = upgraded ? stampSettledSends(next, hydrated, currentNow) : hydrated;
    rememberDismissedSends(tabId, settled);
    const retained = retainTabSends(settled, currentNow);
    if (!sameList(current, retained)) {
      setTab(tabId, retained);
    }
    if (upgraded) {
      persistDiff(tabId, next, retained, settled);
    }
    hydrationStates.set(tabId, state === "ready" ? "ready" : "error");
    notify(tabId);
  }).catch(() => {
    if (hydrationGenerations.get(tabId) !== generation) return;
    hydrationStates.set(tabId, "error");
    notify(tabId);
  }).finally(() => {
    if (hydrationTasks.get(tabId) === task) hydrationTasks.delete(tabId);
    if (hydrationGenerations.get(tabId) === generation) hydrationRemovedIds.delete(tabId);
    trimCachedTabs();
  });
  hydrationTasks.set(tabId, task);
  trimCachedTabs();
  return task;
}

function retryTabHydration(tabId: string): Promise<void> {
  if (hydrationStates.get(tabId) !== "error") return ensureTabHydrated(tabId);
  hydrationStates.delete(tabId);
  initialReconcileCompleteByTab.delete(tabId);
  bumpTabReconcileGeneration(tabId);
  return ensureTabHydrated(tabId);
}

function sameList(left: readonly DeliverySend[], right: readonly DeliverySend[]): boolean {
  return left.length === right.length && left.every((send, index) => send === right[index]);
}

function persistDiff(
  tabId: string, previous: readonly DeliverySend[], next: readonly DeliverySend[], logicalNext = next,
): void {
  const before = new Map(previous.map((send) => [send.id, send]));
  const after = new Map(next.map((send) => [send.id, send]));
  const logical = new Map(logicalNext.map((send) => [send.id, send]));
  for (const [sendId, current] of after) {
    const prior = before.get(sendId);
    if (prior === current || (prior && sameDurableSend(prior, current))) continue;
    void activeRepository.persist(tabId, prior, current);
  }
  for (const [sendId, prior] of before) {
    if (!after.has(sendId)) {
      const logicalSend = logical.get(sendId);
      if (logicalSend?.dismissed) void activeRepository.persistDismissal(tabId, logicalSend);
      else if (prior.dismissed) void activeRepository.persistDismissal(tabId, prior);
      else if (logicalSend && chatSendRetention(logicalSend) === "settled") void activeRepository.persist(tabId, prior, logicalSend);
      else void activeRepository.remove(tabId, sendId, prior);
    }
  }
  for (const [sendId, send] of logical) {
    if (!before.has(sendId) && !after.has(sendId) && send.dismissed) {
      void activeRepository.persistDismissal(tabId, send);
    }
  }
}

function applyPersistedRecord(tabId: string, sendId: string, record?: ChatSendDurableRecord): void {
  const current = sendsByTab.get(tabId) ?? EMPTY;
  const existing = current.find((send) => send.id === sendId);
  if (record?.deleted) {
    if (!existing) return;
    setTab(tabId, retainTabSends(current.filter((send) => send.id !== sendId)));
    notify(tabId);
    return;
  }
  const persisted = record ? decodeChatSend(record) : null;
  if (!persisted) return;
  const rawMerged = existing ? mergeChatSendRecord(existing, undefined, persisted) : { ...persisted, restored: true };
  // Another window taking over with a new retry token transfers ownership away from this window.
  const merged = existing && persisted.correlationId !== existing.correlationId
    ? { ...rawMerged, ownedLocally: undefined, restored: true }
    : rawMerged;
  if (existing && sameDurableSend(existing, merged)) return;
  const next = existing
    ? current.map((send) => send.id === sendId ? merged : send)
    : [...current, merged];
  rememberDismissedSends(tabId, next);
  setTab(tabId, retainTabSends(next));
  notify(tabId);
}

function onRepositoryChange(tabId: string, sendId: string): void {
  void Promise.all([activeRepository.read(tabId, sendId), activeRepository.readDismissal(tabId, sendId)])
    .then(([record, marker]) => {
      applyPersistedRecord(tabId, sendId, record);
      if (marker && rememberDismissalMarker(tabId, marker)) notify(tabId);
    });
}

export function readChatSends(tabId: string): readonly DeliverySend[] {
  touchTab(tabId);
  void ensureTabHydrated(tabId);
  return sendsByTab.get(tabId) ?? EMPTY;
}

function readChatSendSnapshot(tabId: string): ChatSendSnapshot {
  const sends = sendsByTab.get(tabId) ?? EMPTY;
  const hydration = hydrationStates.get(tabId) ?? "pending";
  const reconciled = initialReconcileCompleteByTab.get(tabId) === true;
  const dismissalRevision = dismissalRevisionByTab.get(tabId) ?? 0;
  const unownedHeld = unownedHeldCount(tabId);
  const hostStatuses = readHostChatSendStatuses(tabId);
  const queue = queuesByTab.get(tabId) ?? EMPTY_QUEUE;
  const current = snapshotsByTab.get(tabId);
  if (current?.sends === sends && current.hydration === hydration && current.reconciled === reconciled
    && current.dismissalRevision === dismissalRevision && current.unownedHeld === unownedHeld
    && current.hostStatuses === hostStatuses && current.queue === queue) return current;
  const next = { sends, hydration, reconciled, dismissalRevision, unownedHeld, hostStatuses, queue };
  snapshotsByTab.set(tabId, next);
  return next;
}

export function readChatSendDismissalMarkers(
  tabId: string, rows: readonly NormalizedChatMessage[],
): readonly ChatSendDismissalMarker[] {
  touchTab(tabId);
  const lookup = getDismissalLookup(tabId);
  const result = new Map<string, ChatSendDismissalMarker>();
  const recent = dismissalMarkersByTab.get(tabId);

  for (const { row, identity } of dismissalIdentities(rows)) {
    let cached = lookup.rows.get(row);
    const markers = [...(cached?.markers ?? EMPTY_DISMISSALS)];
    for (const marker of recent?.values() ?? []) {
      if (chatSendDismissalMatchesIdentity(marker, identity)) markers.push(marker);
    }
    const unique = mergeDismissalMarkers(markers);
    if (cached && cached.state !== "pending" && !sameMarkerList(cached.markers, unique)) {
      cached = { state: cached.state, markers: unique };
      lookup.rows.set(row, cached);
    }
    for (const marker of unique) result.set(marker.sendId, marker);
  }
  const ordered = [...result.values()].sort((left, right) => left.order - right.order);
  if (sameMarkerList(lookup.result, ordered)) return lookup.result;
  lookup.result = ordered;
  return lookup.result;
}

export function requestChatSendDismissalMarkers(
  tabId: string, rows: readonly NormalizedChatMessage[],
): Promise<void> {
  const lookup = getDismissalLookup(tabId);
  const identities = dismissalIdentities(rows);
  const requestedRows = new Set<NormalizedChatMessage>();
  const requested = identities.filter(({ row }) => {
    if (lookup.rows.has(row) || requestedRows.has(row)) return false;
    requestedRows.add(row);
    return true;
  });
  if (requested.length > 0) {
    const currentLookup = lookup;
    const sourceRepository = activeRepository;
    const task = sourceRepository.loadDismissals(tabId, requested.map(({ identity }) => identity)).then((markers) => {
      if (dismissalLookupByTab.get(tabId) !== currentLookup) return;
      let found = false;
      for (const { row, identity } of requested) {
        const matches = mergeDismissalMarkers([
          ...markers.filter((marker) => chatSendDismissalMatchesIdentity(marker, identity)),
          ...(dismissalMarkersByTab.get(tabId)?.values() ?? []),
        ].filter((marker) => chatSendDismissalMatchesIdentity(marker, identity)));
        currentLookup.rows.set(row, { state: "ready", markers: matches });
        found ||= matches.length > 0;
      }
      if (!found) return;
      dismissalRevisionByTab.set(tabId, (dismissalRevisionByTab.get(tabId) ?? 0) + 1);
      notify(tabId);
    }).catch(() => {
      if (dismissalLookupByTab.get(tabId) !== currentLookup) return;
      for (const { row } of requested) currentLookup.rows.set(row, { state: "error", markers: EMPTY_DISMISSALS });
    });
    for (const { row } of requested) lookup.rows.set(row, { state: "pending", markers: EMPTY_DISMISSALS, task });
    return task;
  }
  const pending = [...new Set(identities.flatMap(({ row }) => {
    const cached = lookup.rows.get(row);
    return cached?.state === "pending" && cached.task ? [cached.task] : [];
  }))];
  return Promise.all(pending).then(() => {});
}

function getDismissalLookup(tabId: string): ChatSendDismissalLookup {
  let lookup = dismissalLookupByTab.get(tabId);
  if (!lookup) {
    lookup = { rows: new WeakMap(), result: EMPTY_DISMISSALS };
    dismissalLookupByTab.set(tabId, lookup);
  }
  return lookup;
}

function dismissalIdentities(
  rows: readonly NormalizedChatMessage[],
): Array<{ row: NormalizedChatMessage; identity: ChatSendDismissalIdentity }> {
  const result: Array<{ row: NormalizedChatMessage; identity: ChatSendDismissalIdentity }> = [];
  for (const row of rows) {
    const identity = chatSendDismissalIdentity(row);
    if (identity) result.push({ row, identity });
  }
  return result;
}

function mergeDismissalMarkers(markers: readonly ChatSendDismissalMarker[]): ChatSendDismissalMarker[] {
  const byId = new Map<string, ChatSendDismissalMarker>();
  for (const marker of markers) {
    const current = byId.get(marker.sendId);
    const merged = mergeChatSendDismissalMarker(current, marker);
    byId.set(marker.sendId, current && sameChatSendDismissalMarker(current, merged) ? current : merged);
  }
  return [...byId.values()].sort((left, right) => left.order - right.order);
}

function sameMarkerList(left: readonly ChatSendDismissalMarker[], right: readonly ChatSendDismissalMarker[]): boolean {
  return left.length === right.length && left.every((marker, index) => {
    const candidate = right[index];
    return candidate != null && sameChatSendDismissalMarker(marker, candidate);
  });
}

export function ensureChatSendTabHydrated(tabId: string): Promise<void> {
  return ensureTabHydrated(tabId);
}

export function retryChatSendTabHydration(tabId: string): Promise<void> {
  return retryTabHydration(tabId);
}

export function isChatSendTabHydrated(tabId: string): boolean {
  return hydrationStates.get(tabId) === "ready";
}

export function chatSendTabHydrationState(tabId: string): ChatSendHydrationState {
  return hydrationStates.get(tabId) ?? "pending";
}

export function chatSendReconcileGeneration(tabId: string): string {
  return `${reconcileEpoch}:${tabReconcileGenerations.get(tabId) ?? 0}`;
}

export function isChatSendInitialReconcileComplete(tabId: string): boolean {
  return initialReconcileCompleteByTab.get(tabId) === true;
}

export function markChatSendInitialReconcileComplete(tabId: string, expectedGeneration?: string): void {
  if (expectedGeneration !== undefined && expectedGeneration !== chatSendReconcileGeneration(tabId)) return;
  if (initialReconcileCompleteByTab.get(tabId) === true) return;
  initialReconcileCompleteByTab.set(tabId, true);
  notify(tabId);
}

export function currentChatSendNowMs(): number {
  return nowMs();
}

export function chatSendPersistenceState(): ReturnType<ChatSendRepositoryPort["state"]> {
  return activeRepository.state();
}

export function __setChatSendRepositoryForTest(next: ChatSendRepositoryPort | null): void {
  unsubscribeRepository();
  activeRepository = next ?? repository;
  unsubscribeRepository = activeRepository.subscribe(onRepositoryChange);
  forgetChatSendsInMemory();
}

export function __setChatSendClockForTest(clock: (() => number) | null): void {
  nowMs = clock ?? Date.now;
}

export function addChatSend(tabId: string, send: DeliverySend): void {
  if (readChatSends(tabId).some((existing) => existing.id === send.id)) return;
  const owned = !send.restored && !send.status?.system_send && send.ownedLocally !== false
    ? { ...send, ownedLocally: true } : send;
  publish(tabId, [...readChatSends(tabId), owned]);
}

export function removeChatSend(tabId: string, id: string): void {
  const current = readChatSends(tabId);
  const next = current.filter((send) => send.id !== id && send.correlationId !== id);
  if (next.length !== current.length) publish(tabId, next);
}

function updateHostStatus(status: ChatSendStatus): void {
  const current = hostStatusesByTab.get(status.tab_id);
  const prior = current?.get(status.send_id);
  if (prior && prior.ledger_id === status.ledger_id && prior.sequence > status.sequence) return;
  if (prior?.state === "delivered" && status.state !== "delivered") return;
  const changed = !sameDeliveryStatus(prior, status);
  recordChatStateWrite(status.tab_id, ChatStateWriter.SendsStatus, changed);
  if (!changed) return;
  hostStatusesByTab.set(status.tab_id, new Map(current).set(status.send_id, status));
}

export function readHostChatSendStatuses(tabId: string): ReadonlyMap<string, ChatSendStatus> {
  return hostStatusesByTab.get(tabId) ?? EMPTY_HOST_STATUSES;
}

export function readComposerQueue(tabId: string): ComposerSendQueue {
  return queuesByTab.get(tabId) ?? EMPTY_QUEUE;
}

export function observeComposerQueue(tabId: string, queue: ComposerSendQueue, readSeq?: number): void {
  if (!sameComposerQueue(queuesByTab.get(tabId) ?? EMPTY_QUEUE, queue)) queuesByTab.set(tabId, queue);
  const edits = new Map(queue.edits.map(edit => [edit.correlationId, edit]));
  updateQueueEdits(tabId, edits);
  notifyIfLoadedSnapshotChanged(tabId);
  notifyHostSendEvidence(tabId, { kind: "queue", queue, readSeq });
}

export function observeComposerQueueEdit(tabId: string, edit: QueuedSendEdit): void {
  updateQueueEdits(tabId, new Map([[edit.correlationId, edit]]));
}

export function observeComposerQueueCancelled(tabId: string, key: Pick<QueuedSendKey, "sendId" | "correlationId">): void {
  const queue = queuesByTab.get(tabId);
  if (queue) {
    const items = queue.items.filter(item => item.sendId !== key.sendId && item.correlationId !== key.correlationId);
    if (items.length !== queue.items.length) queuesByTab.set(tabId, { ...queue, items });
  }
  const current = readChatSends(tabId);
  const next = current.map(send => !send.dismissed
    && (send.status?.send_id === key.sendId || send.correlationId === key.correlationId)
    ? { ...send, dismissed: true }
    : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
  else notifyIfLoadedSnapshotChanged(tabId);
}

function updateQueueEdits(tabId: string, edits: ReadonlyMap<string, QueuedSendEdit>): void {
  if (!edits.size) return;
  const current = readChatSends(tabId);
  const next = current.map(send => {
    const edit = send.correlationId && edits.get(send.correlationId);
    return edit ? applyQueuedSendEdit(send, edit) : send;
  });
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}

export function subscribePrewriteAuthRefusal(
  tabId: string,
  listener: (status: ChatSendStatus) => void,
): () => void {
  const existing = prewriteAuthRefusalListeners.get(tabId) ?? new Set<(status: ChatSendStatus) => void>();
  existing.add(listener);
  prewriteAuthRefusalListeners.set(tabId, existing);
  return () => {
    existing.delete(listener);
    if (existing.size === 0) prewriteAuthRefusalListeners.delete(tabId);
  };
}

function notifyPrewriteAuthRefusal(tabId: string, status: ChatSendStatus): void {
  for (const listener of prewriteAuthRefusalListeners.get(tabId) ?? []) listener(status);
}

export function nextHostReadSeq(): number {
  hostReadSeq += 1;
  return hostReadSeq;
}

export function currentHostReadSeq(): number {
  return hostReadSeq;
}

export function subscribeHostSendEvidence(
  tabId: string,
  listener: (evidence: HostSendEvidence) => void,
): () => void {
  let existing = hostEvidenceListeners.get(tabId);
  if (!existing) hostEvidenceListeners.set(tabId, (existing = new Set()));
  existing.add(listener);
  return () => {
    existing!.delete(listener);
    if (existing!.size === 0) hostEvidenceListeners.delete(tabId);
  };
}

export function onChatSendMemoryReset(listener: () => void): () => void {
  memoryResetListeners.add(listener);
  return () => { memoryResetListeners.delete(listener); };
}

function notifyHostSendEvidence(tabId: string, evidence: HostSendEvidence): void {
  for (const listener of [...(hostEvidenceListeners.get(tabId) ?? [])]) listener(evidence);
}

/** A refused message stays retryable with all its parts until the composer has taken it back. */
function keepRefused(sends: readonly DeliverySend[], refusals: readonly ChatSendStatus[]): DeliverySend[] {
  return sends.map(send => {
    const refusal = refusals.find(status => send.status?.send_id === status.send_id
      || (status.correlationId ?? status.send_id) === (send.correlationId ?? send.id));
    if (!refusal || deliveryState(send) === "delivered") return send;
    const requestError = authoredCause(formatPrewriteAuthRefusal(refusal.error));
    return send.requestFailed && !send.status && send.requestError === requestError ? send
      : { ...send, status: undefined, requestFailed: true, requestUncertain: false, requestError };
  });
}

export function observeDeliveryStatus(status: ChatSendStatus): void | Promise<void> { return observeStatus(status); }

function observeStatus(status: ChatSendStatus, restored = false): void | Promise<void> {
  if (status.state === "failed" && isProvenPrewriteAuthRefusal(status.error)) {
    updateHostStatus(status);
    const current = readChatSends(status.tab_id);
    const next = keepRefused(current, [status]);
    if (next.some((send, index) => send !== current[index])) publish(status.tab_id, next);
    else notifyIfLoadedSnapshotChanged(status.tab_id);
    notifyPrewriteAuthRefusal(status.tab_id, status);
    notifyHostSendEvidence(status.tab_id, { kind: "status", status });
    return;
  }
  if (status.system_send && status.correlationId && !readChatSends(status.tab_id)
    .some(send => send.id === status.send_id || send.correlationId === status.correlationId)) return restoreSystemChatSend(status, restored);
  updateHostStatus(status);
  const current = readChatSends(status.tab_id);
  const observedAtMs = nowMs();
  const next = current.map((send) => applyDeliveryStatus(send, status, observedAtMs));
  if (next.some((send, index) => send !== current[index])) publish(status.tab_id, next);
  else notifyIfLoadedSnapshotChanged(status.tab_id);
  notifyHostSendEvidence(status.tab_id, { kind: "status", status });
}

async function restoreSystemChatSend(status: ChatSendStatus, restored = false): Promise<void> {
  const sourceRepository = activeRepository;
  await ensureTabHydrated(status.tab_id);
  if (sourceRepository !== activeRepository) return;
  const marker = dismissalMarkersByTab.get(status.tab_id)?.get(status.send_id)
    ?? await sourceRepository.readDismissal(status.tab_id, status.send_id);
  if (sourceRepository !== activeRepository) return;
  if (marker) {
    if (rememberDismissalMarker(status.tab_id, marker)) notify(status.tab_id);
    return;
  }
  updateHostStatus(status);
  const current = readChatSends(status.tab_id);
  const existing = current.some(send => send.id === status.send_id || send.correlationId === status.correlationId);
  const next = existing
    ? current.map((send) => applyDeliveryStatus(send, status))
    : [...current, applyDeliveryStatus({
        id: status.send_id, correlationId: status.correlationId, restored,
        content: status.system_send!.content, sentAtMs: status.system_send!.sent_at_ms,
      }, status)];
  if (!existing || next.some((send, index) => send !== current[index])) publish(status.tab_id, next);
  else notifyIfLoadedSnapshotChanged(status.tab_id);
}

export function failChatSendRequest(
  tabId: string,
  id: string,
  reason?: unknown,
  options?: { autoResendable?: boolean },
): void {
  const current = readChatSends(tabId);
  const next = current.map((send) => (send.id === id || send.correlationId === id) && deliveryState(send) !== "delivered"
    ? {
        ...send,
        requestFailed: true,
        requestUncertain: false,
        admissionSettled: true,
        autoResendable: options?.autoResendable,
        requestError: chatSendFailureReason(reason ?? send.requestError),
      }
    : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}

export function reconcileChatSendAdmission(
  tabId: string, correlationId: string, evidence: AdmissionEvidence, proof?: Omit<DurableTokenProof, "tabId">,
): void {
  const current = readChatSends(tabId);
  const resolvedProof = proof ? { ...proof, tabId } : undefined;
  const next = current.map((send) => send.correlationId === correlationId
    ? reconcileAdmissionEvidence(send, evidence, resolvedProof) : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}

export function recordRemoteChatSendFailure(tabId: string, correlationId: string, failure: NonNullable<DeliverySend["remoteFailure"]>): void {
  const current = readChatSends(tabId);
  const next = current.map(send => send.correlationId === correlationId && !send.status && deliveryState(send) !== "delivered"
    ? { ...send, remoteFailure: failure, requestFailed: failure.neverWritten === true, requestUncertain: failure.neverWritten !== true,
        requestError: failure.neverWritten === true ? ZERO_WRITE_REFUSAL_CODE : undefined, admissionSettled: failure.neverWritten === true }
    : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}

export function tabsWithUnsettledChatSendsForPeer(peerId: string): string[] {
  const prefix = `mesh:${peerId}/`;
  const tabs: string[] = [];
  for (const [tabId, sends] of sendsByTab) {
    if (!tabId.startsWith(prefix)) continue;
    if (sends.some(send => !send.dismissed && !send.status && !send.admissionSettled && Boolean(send.correlationId))) {
      tabs.push(tabId);
    }
  }
  return tabs;
}

export function recordChatSendAdmissionFailure(tabId: string, correlationId: string, hadResponse: boolean, reason?: unknown): void {
  const current = readChatSends(tabId);
  const next = current.map((send) => {
    if (send.correlationId !== correlationId) return send;
    const requestError = chatSendFailureReason(reason);
    const withResponse = send.requestHadResponse === hadResponse && send.requestError === requestError
      ? send
      : { ...send, requestHadResponse: hadResponse, requestError };
    return reconcileAdmissionEvidence(withResponse, "unknown");
  });
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}

export function reconcileDeliveryStatuses(
  tabId: string, statuses: readonly ChatSendStatus[], requested?: readonly DeliverySend[],
  requestedHost = readHostChatSendStatuses(tabId), readSeq?: number,
): void {
  for (const status of statuses) {
    if (status.system_send && status.correlationId) observeStatus(status, true);
  }
  const prewriteRefusals = statuses.filter(
    (status) => status.state === "failed" && isProvenPrewriteAuthRefusal(status.error),
  );
  const current = readChatSends(tabId);
  const kept = prewriteRefusals.length ? keepRefused(current, prewriteRefusals) : current;
  const next = reconcileDeliveryStatusesModel(kept,
    prewriteRefusals.length ? statuses.filter(status => !prewriteRefusals.includes(status)) : statuses, requested);
  // A pruned stale hold or aged-out settled send shortens the list, which an element-wise check alone would miss.
  const currentNow = nowMs();
  if (next.length !== current.length || next.some((send, index) => send !== current[index])
    || next.some((send) => isSettledSendExpired(send, currentNow))) publish(tabId, next);
  for (const status of prewriteRefusals) {
    const prior = requestedHost.get(status.send_id);
    if (!prior || prior.state !== "failed") notifyPrewriteAuthRefusal(tabId, status);
  }
  const reconciled = new Map(statuses.map(status => [status.send_id, status]));
  const host = readHostChatSendStatuses(tabId);
  for (const [id, currentStatus] of host) {
    const read = reconciled.get(id);
    if ((currentStatus !== requestedHost.get(id) && (!read || (read.ledger_id === currentStatus.ledger_id && currentStatus.sequence > read.sequence)))
      || (read && currentStatus.state === "delivered" && read.state !== "delivered")) reconciled.set(id, currentStatus);
  }
  if (host.size !== reconciled.size || [...reconciled].some(([id, read]) => !sameDeliveryStatus(host.get(id), read))) {
    hostStatusesByTab.set(tabId, reconciled);
  }
  notifyIfLoadedSnapshotChanged(tabId);
  notifyHostSendEvidence(tabId, { kind: "reconcile_statuses", statuses, readSeq });
}

export function bindChatSendChoice(tabId: string, id: string, choiceReply: NonNullable<DeliverySend["choiceReply"]>): void {
  const current = readChatSends(tabId);
  if (!current.some(send => send.id === id && !send.choiceReply)) return;
  publish(tabId, current.map(send => send.id === id && !send.choiceReply ? { ...send, choiceReply } : send));
}

export function beginChatSendRetry(
  tabId: string,
  id: string,
  options?: {
    retriedAtMs?: number;
    echoBoundary?: DeliverySend["echoBoundary"];
    automatic?: boolean;
    target?: DeliverySend["target"];
    currentRecipient?: NonNullable<DeliverySend["target"]>["expectedRecipient"] | null;
    lastStopAt?: number;
  },
): DeliverySend | undefined {
  const current = readChatSends(tabId);
  const send = current.find((item) => item.id === id);
  if (!send || deleting.has(deletionKey(tabId, id))) return;
  const retryClockMs = options?.retriedAtMs ?? nowMs();
  if (options?.automatic
    ? !canAutoResend(send, {
      currentRecipient: options.currentRecipient,
      nowMs: retryClockMs,
      sends: current,
      lastStopAt: options.lastStopAt,
    })
    : !canRetryChatSend(send)) return;
  // Named after the failed attempt: every window that retries it asks with one token, and the host accepts a token once.
  const correlationId = `retry:${send.status?.send_id ?? send.correlationId ?? send.id}`;
  const retriedAtMs = Math.max(send.sentAtMs, send.retriedAtMs ?? 0, retryClockMs);
  const retiredSendIds = send.status
    ? [...new Set([...(send.retiredSendIds ?? []), send.status.send_id])]
    : send.retiredSendIds;
  const autoResendCount = options?.automatic ? (send.autoResendCount ?? 0) + 1 : send.autoResendCount;
  const next: DeliverySend = {
    ...send,
    retriedAtMs,
    settledAtMs: undefined,
    autoResendable: undefined,
    ...(autoResendCount ? { autoResendCount } : {}),
    ...(options && "target" in options ? { target: options.target } : {}),
    echo: undefined,
    echoBoundary: options && "echoBoundary" in options ? options.echoBoundary : undefined,
    wasHeld: undefined,
    startedTurn: undefined,
    startedAfterStop: undefined,
    requestFailed: false,
    requestError: undefined,
    requestUncertain: false,
    requestHadResponse: undefined,
    admissionSettled: undefined,
    status: undefined,
    matchedRow: undefined,
    remoteFailure: undefined,
    queueEdit: undefined,
    ownedLocally: true,
    restored: undefined,
    correlationId,
    ...(retiredSendIds?.length ? { retiredSendIds } : {}),
  };
  publish(tabId, current.map((item) => item.id === id ? next : item));
  return next;
}

export function setChatSendDraft(
  tabId: string, id: string, draft: DeliveryDraft | undefined, target?: DeliverySend["target"],
): void {
  const current = readChatSends(tabId);
  const next = current.map((send) => send.id === id && (!sameDraft(send.draft, draft) || (target && send.target !== target))
    ? { ...send, draft, target: target ?? send.target } : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}

function sameDraft(left: DeliveryDraft | undefined, right: DeliveryDraft | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Content can morph (a transcription placeholder); the send's key never does. */
export function updateChatSendContent(tabId: string, id: string, content: string): void {
  const current = readChatSends(tabId);
  if (!current.some((send) => send.id === id && send.content !== content)) return;
  publish(tabId, current.map((send) => (send.id === id ? { ...send, content } : send)));
}

/** An echo identity is recorded once; later passes never re-pair a reconciled send. */
export function recordChatSendEchoes(tabId: string, echoes: ReadonlyMap<string, SendEcho>): void {
  const current = readChatSends(tabId);
  if (!current.some((send) => send.echo == null && echoes.has(send.id) && deliveryState(send) !== "failed")) {
    recordChatStateWrite(tabId, ChatStateWriter.SendsEcho, false);
    return;
  }
  publish(tabId, current.map((send) => {
    const echo = echoes.get(send.id);
    if (send.echo != null || echo == null || deliveryState(send) === "failed") return send;
    return send.requestUncertain ? { ...send, echo, requestUncertain: false } : { ...send, echo };
  }), ChatStateWriter.SendsEcho);
}

export function chatSendAt(tabId: string, id: string | undefined): number | null {
  if (!id) return null;
  return readChatSends(tabId).find((send) => send.id === id || send.correlationId === id)?.sentAtMs ?? null;
}

/** Drops the in-memory copy as a restart does; callers await the tab hydration boundary. */
export function forgetChatSendsInMemory(): void {
  for (const tabId of hydrationTasks.keys()) {
    hydrationGenerations.set(tabId, (hydrationGenerations.get(tabId) ?? 0) + 1);
  }
  sendsByTab.clear();
  cachedTabs.clear();
  hydrationStates.clear();
  initialReconcileCompleteByTab.clear();
  tabReconcileGenerations.clear();
  reconcileEpoch += 1;
  hydrationTasks.clear();
  hydrationRemovedIds.clear();
  snapshotsByTab.clear();
  hostStatusesByTab.clear();
  queuesByTab.clear();
  dismissalMarkersByTab.clear();
  dismissalLookupByTab.clear();
  dismissalRevisionByTab.clear();
  hostReadSeq = 0;
  for (const listener of [...memoryResetListeners]) listener();
  for (const set of listeners.values()) for (const listener of set) listener();
}

function publish(tabId: string, next: readonly DeliverySend[], writer = ChatStateWriter.SendsStatus): void {
  const previous = sendsByTab.get(tabId) ?? EMPTY;
  const currentNow = nowMs();
  const stamped = stampSettledSends(previous, next, currentNow);
  if (hydrationStates.get(tabId) === "pending") {
    const retainedIds = new Set(stamped.map((send) => send.id));
    let removed = hydrationRemovedIds.get(tabId);
    if (!removed) hydrationRemovedIds.set(tabId, (removed = new Set()));
    for (const send of previous) if (!retainedIds.has(send.id)) removed.add(send.id);
  }
  rememberDismissedSends(tabId, stamped);
  const retained = retainTabSends(stamped, currentNow);
  const changed = !sameList(previous, retained);
  recordChatStateWrite(tabId, writer, changed, retained.length);
  if (!changed) return;
  setTab(tabId, retained);
  persistDiff(tabId, previous, retained, stamped);
  if (stamped.some((send) => isSettledSendExpired(send, currentNow))) {
    void activeRepository.pruneSettled?.(tabId);
  }
  notify(tabId);
  trimCachedTabs();
}

function retainTabSends(sends: readonly DeliverySend[], currentNow = nowMs()): readonly DeliverySend[] {
  return retainChatSends(sends, currentNow, MAX_SENDS_PER_TAB);
}

function subscribe(tabId: string, onChange: () => void): () => void {
  touchTab(tabId);
  const existing = listeners.get(tabId) ?? new Set<() => void>();
  existing.add(onChange);
  listeners.set(tabId, existing);
  return () => {
    existing.delete(onChange);
    if (existing.size === 0) listeners.delete(tabId);
    trimCachedTabs();
  };
}

export function useChatSends(tabId: string): readonly DeliverySend[] {
  return useChatSendSnapshot(tabId).sends;
}

export function useChatSendSnapshot(tabId: string): ChatSendSnapshot {
  const subscribeToTab = useCallback((onChange: () => void) => subscribe(tabId, onChange), [tabId]);
  const read = useCallback(() => readChatSendSnapshot(tabId), [tabId]);
  const snapshot = useSyncExternalStore(subscribeToTab, read, read);
  useEffect(() => {
    const task = hydrationStates.get(tabId) === "error"
      ? retryTabHydration(tabId)
      : ensureTabHydrated(tabId);
    void task;
  }, [tabId]);
  return snapshot;
}

export type ChatSendDismissal = { send_id: string; send: ChatSend };

export function observeChatSendDismissal(tabId: string, receipt: ChatSendDismissal): void {
  const current = readChatSends(tabId);
  const matches = (send: DeliverySend) => send.id === receipt.send.id
    || (receipt.send.correlationId != null && send.correlationId === receipt.send.correlationId);
  const matched = current.filter(matches);
  if (matched.length === 0) {
    const dismissed = { ...receipt.send, dismissed: true } as DeliverySend;
    const markerChanged = rememberDismissalMarker(tabId,
      encodeChatSendDismissalMarker(tabId, dismissed));
    if (chatSendRetention(dismissed) === "active") {
      publish(tabId, [...current, dismissed]);
      return;
    }
    if (markerChanged) {
      notify(tabId);
      void activeRepository.persistDismissal(tabId, dismissed);
    }
    return;
  }

  let markerChanged = false;
  for (const send of matched) {
    markerChanged = rememberDismissalMarker(tabId, encodeChatSendDismissalMarker(tabId, {
      ...send,
      dismissed: true,
      echo: send.echo ?? receipt.send.echo,
      matchedRow: send.matchedRow ?? receipt.send.matchedRow,
    })) || markerChanged;
  }
  const next = current.map((send) => matches(send) && !send.dismissed ? { ...send, dismissed: true,
    echo: send.echo ?? receipt.send.echo, matchedRow: send.matchedRow ?? receipt.send.matchedRow } : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
  else if (markerChanged) {
    notify(tabId);
    for (const send of matched) void activeRepository.persistDismissal(tabId, send);
  }
}

export function beginChatSendDeletion(tabId: string, id: string): DeliverySend | undefined {
  const send = readChatSends(tabId).find((item) => item.id === id);
  const key = deletionKey(tabId, id);
  if (!send || !canDeleteChatSend(send) || deleting.has(key)) return;
  deleting.add(key);
  return send;
}

export async function persistLocalChatSendDismissal(tabId: string, send: DeliverySend, options?: { deliveredHistory: true }): Promise<void> {
  if (!canDismissSettledChatSend(send) && !(options?.deliveredHistory && !send.dismissed && deliveryState(send) === "delivered")) return;
  const dismissed = { ...send, dismissed: true };
  await activeRepository.persistDismissal(tabId, dismissed);
  if (activeRepository.state() !== "ready") throw new Error("Message could not be removed. Try again.");
  observeChatSendDismissal(tabId, { send_id: send.status?.send_id ?? send.id, send: dismissed });
}

export function endChatSendDeletion(tabId: string, id: string): void {
  deleting.delete(deletionKey(tabId, id));
}

export function setDroppedUploads(tabId: string, id: string, names: string[]): void {
  const current = readChatSends(tabId);
  const next = current.map((send) => send.id === id && JSON.stringify(send.droppedUploads) !== JSON.stringify(names)
    ? { ...send, droppedUploads: names } : send);
  if (next.some((send, index) => send !== current[index])) publish(tabId, next);
}
