import type { HostListState, HostTranscriptRow } from "@codeterm/chat-core";
import { deliveryState, isRestoredSendAwaitingReconcile, type DeliverySend } from "./chatDeliveryModel";
import { hostReceiptIdentity, hostRowIdentity } from "./hostReceiptIdentity";

export interface ReceiptScope { sessionId: string | null; nonce: string | null | undefined }
function originalScope(send: DeliverySend, current?: ReceiptScope): "current" | "foreign" | "unknown" {
  if (!current) return "current";
  const expected = send.target?.expectedRecipient;
  const sessionId = (expected?.session_id ?? send.echoBoundary?.sourceSessionId ?? send.status?.system_send?.placement?.sourceSessionId) || null;
  const nonce = (expected?.binding_nonce ?? send.localAttempt?.bindingNonce ?? send.echoBoundary?.sessionBindingNonce) || null;
  if (nonce != null && current.nonce != null && nonce !== current.nonce) return "foreign";
  if (sessionId != null && current.sessionId != null && sessionId !== current.sessionId) return "foreign";
  return nonce != null && nonce === current.nonce || sessionId != null && sessionId === current.sessionId ? "current" : "unknown";
}

export interface HostDeliveryRows {
  rows: { row: HostTranscriptRow; receipt?: DeliverySend }[];
  tail: DeliverySend[];
  history?: DeliverySend[];
}

export class HostDeliveryProjection {
  private tail = new Set<string>();
  private epoch: string | null = null;
  private painted: HostDeliveryRows = { rows: [], tail: [] };
  private sourceRows: readonly HostTranscriptRow[] | undefined;
  private receipts: readonly DeliverySend[] | undefined;
  private picture: readonly HostTranscriptRow[];
  private phase: HostListState["phase"] = "empty";
  private revision: number | undefined;
  private seenLocal = new Set<string>();
  private attachAdmissions = new Set<string>();
  private fresh = new Set<string>();
  private seenRows = new Set<string>();
  private priorRows = new Set<string>();
  private grouped = false;
  private deliveredCuts = new Map<string, { attachIdentity?: object; lastUserSeq: number; named: boolean }>();
  private expiredDelivered = new Set<string>();
  private knownDelivered = new Set<string>();
  private deliveredOrder = new Map<string, number>();
  private nextDeliveredOrder = 0;
  private working: boolean | undefined;
  private attachIdentity: object | undefined;
  private scope: ReceiptScope | undefined;
  private restoredReady = true;

  constructor(picture: readonly HostTranscriptRow[] = [], receipts: readonly DeliverySend[] = []) {
    this.picture = picture;
    this.seenLocal = new Set(receipts.map(receipt => receipt.id));
    this.knownDelivered = new Set(receipts.filter(receipt => receipt.status?.state === "delivered").map(receipt => receipt.status!.send_id));
    this.painted = { rows: picture.map(row => ({ row })), tail: [] };
  }

  project(list: Pick<HostListState, "rows" | "epoch" | "phase"> & Partial<Pick<HostListState, "revision" | "generation" | "older" | "attachIdentity">>, receipts: readonly DeliverySend[], scope?: ReceiptScope, working?: boolean, restoredReady = true): HostDeliveryRows {
    if (list.phase === "closed") { this.clear(); return this.painted; }
    const attached = list.phase === "attached";
    const answered = attached || list.phase === "failed" || list.phase === "pending";
    const rows = attached || list.rows.length ? list.rows : this.picture;
    if (list.phase === this.phase && list.revision === this.revision && list.attachIdentity === this.attachIdentity && working === this.working && restoredReady === this.restoredReady && (!attached || list.epoch === this.epoch) && rows === this.sourceRows && receipts === this.receipts
      && scope?.sessionId === this.scope?.sessionId && scope?.nonce === this.scope?.nonce) return this.painted;
    if (attached && list.epoch !== this.epoch) {
      if (this.epoch != null) this.tail = new Set([...this.tail].filter(id => this.attachAdmissions.has(id)));
      for (const id of this.seenRows) this.priorRows.add(id);
      this.seenRows.clear();
      this.epoch = list.epoch;
    }
    const byId = new Map<string, DeliverySend>();
    const local = new Set<string>(), admissions = new Set<string>();
    for (const receipt of receipts) if (!receipt.dismissed && !isRestoredSendAwaitingReconcile(receipt, restoredReady)) {
      const id = receipt.status?.send_id ?? receipt.id;
      byId.set(id, receipt);
      if (receipt.ownedLocally && !receipt.restored) {
        local.add(receipt.id);
        if (!this.seenLocal.has(receipt.id)) {
          admissions.add(receipt.id);
          this.fresh.add(receipt.id);
          if (!attached) this.attachAdmissions.add(receipt.id);
        }
      }
    }
    this.seenLocal = local;
    const receiptIds = new Set(receipts.map(receipt => receipt.id));
    this.attachAdmissions = new Set([...this.attachAdmissions].filter(id => receiptIds.has(id)));
    this.fresh = new Set([...this.fresh].filter(id => receiptIds.has(id)));
    const lastUserSeq = rows.reduce((last, row) => row.type === "user" ? Math.max(last, row.seq) : last, -Infinity);
    this.knownDelivered = new Set([...this.knownDelivered].filter(id => byId.has(id)));
    for (const id of this.deliveredOrder.keys()) if (!byId.has(id)) this.deliveredOrder.delete(id);
    for (const [id, send] of byId) if (send.status?.state === "delivered" && !this.knownDelivered.has(id)) {
      this.knownDelivered.add(id);
      if (send.restored) continue;
      const prior = this.receipts?.find(receipt => receipt.id === send.id);
      if ((prior && prior.status?.state !== "delivered") || this.receipts !== undefined || admissions.has(send.id)) {
        this.deliveredOrder.set(id, ++this.nextDeliveredOrder);
        this.deliveredCuts.set(id, { attachIdentity: list.attachIdentity, lastUserSeq, named: hostReceiptIdentity(send).length > 1 });
      }
    }
    this.expiredDelivered = new Set([...this.expiredDelivered].filter(id => byId.has(id)));
    for (const id of this.deliveredCuts.keys()) if (!byId.has(id)) this.deliveredCuts.delete(id);
    const identities = new Map<string, DeliverySend[]>();
    for (const receipt of byId.values()) for (const key of hostReceiptIdentity(receipt)) {
      const claims = identities.get(key) ?? [];
      if (!claims.some(claim => claim.id === receipt.id)) claims.push(receipt);
      identities.set(key, claims);
    }
    const represented = new Set<string>();
    const entries = rows.map(row => {
      const claims = hostRowIdentity(row, scope?.sessionId).map(key => identities.get(key) ?? []);
      const members = new Map<string, DeliverySend>();
      for (const group of claims) for (const send of group) { represented.add(send.status?.send_id ?? send.id); members.set(send.id, send); }
      const direct = [...members.values()].find(send => (send.status?.send_id ?? send.id) === row.id);
      return { row, receipt: direct ?? (members.size === 1 ? members.values().next().value : undefined) };
    });
    this.seenRows = new Set([...this.seenRows].filter(id => byId.has(id)));
    this.priorRows = new Set([...this.priorRows].filter(id => byId.has(id)));
    if (attached) for (const id of represented) this.seenRows.add(id);
    const tail: DeliverySend[] = [];
    const history: DeliverySend[] = [];
    let forceGroup = false;
    const retained = new Set<string>();
    const historyIds = new Set(this.painted.history?.map(receipt => receipt.id));
    const unnamed = [...byId.values()].filter(send => !send.dismissed && send.status?.state === "delivered"
      && !represented.has(send.status.send_id) && !this.seenRows.has(send.status.send_id) && !this.priorRows.has(send.status.send_id)
      && originalScope(send, scope) !== "foreign" && hostReceiptIdentity(send).length === 1 && this.deliveredOrder.has(send.status.send_id));
    const latestUnnamed = unnamed.reduce<DeliverySend | undefined>((latest, send) => {
      if (!latest) return send;
      const newer = latest.status!.ledger_id === send.status!.ledger_id ? send.status!.sequence > latest.status!.sequence
        : this.deliveredOrder.get(send.status!.send_id)! > this.deliveredOrder.get(latest.status!.send_id)!;
      return newer ? send : latest;
    }, undefined);
    for (const receipt of byId.values()) {
      const id = receipt.id;
      const membership = receipt.status?.send_id ?? id;
      if (represented.has(membership) || this.seenRows.has(membership)) { this.deliveredCuts.delete(membership); continue; }
      if (receipt.status?.state === "delivered" && this.priorRows.has(membership)) { this.deliveredCuts.delete(membership); continue; }
      const owner = originalScope(receipt, scope);
      if (owner === "foreign") continue;
      const state = deliveryState(receipt);
      const waiting = state === "queued" || state === "sending" || state === "written";
      if (!answered && !this.tail.has(receipt.id) && !this.fresh.has(receipt.id) && !historyIds.has(receipt.id)) continue;
      if (receipt.status?.state === "delivered") {
        if (receipt.restored) { this.deliveredCuts.delete(membership); continue; }
        let cut = this.deliveredCuts.get(membership);
        if (!cut && (this.tail.has(id) || historyIds.has(id) || admissions.has(id) || this.attachAdmissions.has(id) || this.deliveredOrder.has(membership))) {
          cut = { attachIdentity: list.attachIdentity, lastUserSeq, named: hostReceiptIdentity(receipt).length > 1 };
          this.deliveredCuts.set(membership, cut);
        }
        if (cut && hostReceiptIdentity(receipt).length > 1) cut.named = true;
        const pageAnswered = cut && answered && cut.attachIdentity !== list.attachIdentity;
        const freshBeforePage = !attached && local.has(id) && this.fresh.has(id);
        if (cut && (pageAnswered || (!cut.named && (lastUserSeq > cut.lastUserSeq || (!freshBeforePage && (working === false || receipt !== latestUnnamed)))))) this.expiredDelivered.add(membership);
        if (this.expiredDelivered.has(membership)) {
          this.deliveredCuts.delete(membership);
          history.push(receipt); forceGroup = true;
          continue;
        }
      } else { this.deliveredCuts.delete(membership); this.expiredDelivered.delete(membership); }
      const windowOwned = local.has(receipt.id) && (answered || this.tail.has(receipt.id));
      if (receipt.status?.state !== "delivered" || this.tail.has(receipt.id) || historyIds.has(id) || admissions.has(receipt.id) || this.attachAdmissions.has(receipt.id) || this.deliveredOrder.has(membership)) {
        if (!this.priorRows.has(membership) && (waiting || this.fresh.has(receipt.id) || windowOwned || receipt.status?.state === "delivered")) {
          tail.push(receipt); retained.add(receipt.id);
        } else { history.push(receipt); forceGroup ||= this.priorRows.has(membership) || (Boolean(receipt.restored) && state === "uncertain" && Boolean(receipt.correlationId)); }
      }
    }
    const order = (left: DeliverySend, right: DeliverySend) =>
      (left.retriedAtMs ?? left.sentAtMs) - (right.retriedAtMs ?? right.sentAtMs) || left.id.localeCompare(right.id);
    history.sort(order);
    this.grouped = history.length > 0 && (this.grouped || history.length > 1 || forceGroup);
    if (!this.grouped && history.length) { tail.push(history[0]); retained.add(history[0].id); history.length = 0; }
    tail.sort(order);
    this.tail = retained;
    if (attached) { this.picture = rows; this.attachAdmissions.clear(); }
    this.phase = list.phase;
    this.revision = list.revision;
    this.attachIdentity = list.attachIdentity; this.working = working; this.restoredReady = restoredReady;
    this.sourceRows = rows; this.receipts = receipts; this.scope = scope;
    if (entries.length !== this.painted.rows.length || entries.some((entry, index) => entry.row !== this.painted.rows[index].row
      || entry.receipt !== this.painted.rows[index].receipt) || tail.length !== this.painted.tail.length
      || tail.some((receipt, index) => receipt !== this.painted.tail[index]) || history.length !== (this.painted.history?.length ?? 0)
      || history.some((receipt, index) => receipt !== this.painted.history?.[index])) this.painted = { rows: entries, tail, ...(history.length ? { history } : {}) };
    return this.painted;
  }

  clear(): void {
    this.tail.clear(); this.seenLocal.clear(); this.attachAdmissions.clear(); this.fresh.clear(); this.seenRows.clear(); this.priorRows.clear();
    this.deliveredCuts.clear(); this.expiredDelivered.clear();
    this.knownDelivered.clear(); this.deliveredOrder.clear(); this.nextDeliveredOrder = 0;
    this.grouped = false; this.scope = undefined; this.picture = []; this.phase = "empty";
    this.revision = undefined;
    this.attachIdentity = undefined; this.working = undefined; this.restoredReady = true;
    this.epoch = null; this.sourceRows = undefined; this.receipts = undefined; this.painted = { rows: [], tail: [] };
  }
}
