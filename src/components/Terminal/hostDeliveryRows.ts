import type { HostListState, HostTranscriptRow } from "@codeterm/chat-core";
import { deliveryState, type DeliverySend } from "./chatDeliveryModel";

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
  private seenLocal = new Set<string>();
  private attachAdmissions = new Set<string>();
  private fresh = new Set<string>();
  private seenRows = new Set<string>();
  private priorRows = new Set<string>();
  private grouped = false;
  private scope: ReceiptScope | undefined;

  constructor(picture: readonly HostTranscriptRow[] = [], receipts: readonly DeliverySend[] = []) {
    this.picture = picture;
    this.seenLocal = new Set(receipts.map(receipt => receipt.id));
    this.painted = { rows: picture.map(row => ({ row })), tail: [] };
  }

  project(list: Pick<HostListState, "rows" | "epoch" | "phase">, receipts: readonly DeliverySend[], scope?: ReceiptScope): HostDeliveryRows {
    if (list.phase === "closed") { this.clear(); return this.painted; }
    const attached = list.phase === "attached";
    const answered = attached || list.phase === "failed" || list.phase === "pending";
    const rows = attached ? list.rows : this.picture;
    if (list.phase === this.phase && (!attached || list.epoch === this.epoch) && rows === this.sourceRows && receipts === this.receipts
      && scope?.sessionId === this.scope?.sessionId && scope?.nonce === this.scope?.nonce) return this.painted;
    if (attached && list.epoch !== this.epoch) {
      if (this.epoch != null) this.tail = new Set([...this.tail].filter(id => this.attachAdmissions.has(id)));
      for (const id of this.seenRows) this.priorRows.add(id);
      this.seenRows.clear();
      this.epoch = list.epoch;
    }
    const byId = new Map<string, DeliverySend>();
    const local = new Set<string>(), admissions = new Set<string>();
    for (const receipt of receipts) if (!receipt.dismissed) {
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
    const represented = new Set(rows.map(row => row.id));
    this.seenRows = new Set([...this.seenRows].filter(id => byId.has(id)));
    this.priorRows = new Set([...this.priorRows].filter(id => byId.has(id)));
    if (attached) for (const id of represented) if (byId.has(id)) this.seenRows.add(id);
    const tail: DeliverySend[] = [];
    const history: DeliverySend[] = [];
    let forceGroup = false;
    const retained = new Set<string>();
    const historyIds = new Set(this.painted.history?.map(receipt => receipt.id));
    for (const [id, receipt] of byId) {
      if (represented.has(id)) continue;
      if (this.seenRows.has(id)) continue;
      const owner = originalScope(receipt, scope);
      if (owner === "foreign") continue;
      const state = deliveryState(receipt);
      const waiting = state === "queued" || state === "sending" || state === "written";
      if (!answered && !this.tail.has(receipt.id) && !this.fresh.has(receipt.id) && !historyIds.has(receipt.id)) continue;
      const windowOwned = local.has(receipt.id) && (answered || this.tail.has(receipt.id));
      if (receipt.status?.state !== "delivered" || this.tail.has(receipt.id) || admissions.has(receipt.id) || this.attachAdmissions.has(receipt.id)) {
        if (!this.priorRows.has(id) && (waiting || this.fresh.has(receipt.id) || windowOwned || receipt.status?.state === "delivered")) {
          tail.push(receipt); retained.add(receipt.id);
        } else { history.push(receipt); forceGroup ||= this.priorRows.has(id); }
      }
    }
    const order = (left: DeliverySend, right: DeliverySend) => left.sentAtMs - right.sentAtMs || left.id.localeCompare(right.id);
    history.sort(order);
    this.grouped = history.length > 0 && (this.grouped || history.length > 1 || forceGroup);
    if (!this.grouped && history.length) { tail.push(history[0]); retained.add(history[0].id); history.length = 0; }
    tail.sort(order);
    this.tail = retained;
    if (attached) { this.picture = rows; this.attachAdmissions.clear(); }
    this.phase = list.phase;
    this.sourceRows = rows; this.receipts = receipts; this.scope = scope;
    const entries = rows.map(row => ({ row, receipt: byId.get(row.id) }));
    if (entries.length !== this.painted.rows.length || entries.some((entry, index) => entry.row !== this.painted.rows[index].row
      || entry.receipt !== this.painted.rows[index].receipt) || tail.length !== this.painted.tail.length
      || tail.some((receipt, index) => receipt !== this.painted.tail[index]) || history.length !== (this.painted.history?.length ?? 0)
      || history.some((receipt, index) => receipt !== this.painted.history?.[index])) this.painted = { rows: entries, tail, ...(history.length ? { history } : {}) };
    return this.painted;
  }

  clear(): void {
    this.tail.clear(); this.seenLocal.clear(); this.attachAdmissions.clear(); this.fresh.clear(); this.seenRows.clear(); this.priorRows.clear();
    this.grouped = false; this.scope = undefined; this.picture = []; this.phase = "empty";
    this.epoch = null; this.sourceRows = undefined; this.receipts = undefined; this.painted = { rows: [], tail: [] };
  }
}
