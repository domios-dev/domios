import type { HostListState, HostTranscriptRow } from "@codeterm/chat-core";
import type { DeliverySend } from "./chatDeliveryModel";

export interface HostDeliveryRows {
  rows: { row: HostTranscriptRow; receipt?: DeliverySend }[];
  tail: DeliverySend[];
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

  constructor(picture: readonly HostTranscriptRow[] = [], receipts: readonly DeliverySend[] = []) {
    this.picture = picture;
    this.seenLocal = new Set(receipts.map(receipt => receipt.id));
    this.painted = { rows: picture.map(row => ({ row })), tail: [] };
  }

  project(list: Pick<HostListState, "rows" | "epoch" | "phase">, receipts: readonly DeliverySend[]): HostDeliveryRows {
    if (list.phase === "closed") { this.clear(); return this.painted; }
    const attached = list.phase === "attached";
    const rows = attached ? list.rows : this.picture;
    if (list.phase === this.phase && (!attached || list.epoch === this.epoch) && rows === this.sourceRows && receipts === this.receipts) return this.painted;
    if (attached && list.epoch !== this.epoch) {
      if (this.epoch != null) this.tail = new Set([...this.tail].filter(id => this.attachAdmissions.has(id)));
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
          if (!attached) this.attachAdmissions.add(receipt.id);
        }
      }
    }
    this.seenLocal = local;
    const receiptIds = new Set(receipts.map(receipt => receipt.id));
    this.attachAdmissions = new Set([...this.attachAdmissions].filter(id => receiptIds.has(id)));
    const represented = new Set(rows.map(row => row.id));
    const tail: DeliverySend[] = [];
    const retained = new Set<string>();
    for (const [id, receipt] of byId) {
      if (represented.has(id)) continue;
      if (!attached && list.phase !== "failed" && !this.tail.has(receipt.id) && !(receipt.ownedLocally && !receipt.restored)) continue;
      if (receipt.status?.state !== "delivered" || this.tail.has(receipt.id) || admissions.has(receipt.id) || this.attachAdmissions.has(receipt.id)) {
        tail.push(receipt); retained.add(receipt.id);
      }
    }
    this.tail = retained;
    if (attached) { this.picture = rows; this.attachAdmissions.clear(); }
    this.phase = list.phase;
    this.sourceRows = rows; this.receipts = receipts;
    const entries = rows.map(row => ({ row, receipt: byId.get(row.id) }));
    if (entries.length !== this.painted.rows.length || entries.some((entry, index) => entry.row !== this.painted.rows[index].row
      || entry.receipt !== this.painted.rows[index].receipt) || tail.length !== this.painted.tail.length
      || tail.some((receipt, index) => receipt !== this.painted.tail[index])) this.painted = { rows: entries, tail };
    return this.painted;
  }

  clear(): void {
    this.tail.clear(); this.seenLocal.clear(); this.attachAdmissions.clear(); this.picture = []; this.phase = "empty";
    this.epoch = null; this.sourceRows = undefined; this.receipts = undefined; this.painted = { rows: [], tail: [] };
  }
}
