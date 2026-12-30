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

  constructor(picture: readonly HostTranscriptRow[] = []) {
    this.painted = { rows: picture.map(row => ({ row })), tail: [] };
  }

  project(list: Pick<HostListState, "rows" | "epoch" | "phase">, receipts: readonly DeliverySend[]): HostDeliveryRows {
    if (list.phase === "closed") { this.clear(); return this.painted; }
    if (list.phase !== "attached") return this.painted;
    if (list.epoch === this.epoch && list.rows === this.sourceRows && receipts === this.receipts) return this.painted;
    if (list.epoch !== this.epoch) { this.tail.clear(); this.epoch = list.epoch; }
    const rows = list.rows;
    const byId = new Map<string, DeliverySend>();
    for (const receipt of receipts) if (!receipt.dismissed) byId.set(receipt.status?.send_id ?? receipt.id, receipt);
    const represented = new Set(rows.map(row => row.id));
    const tail: DeliverySend[] = [];
    const retained = new Set<string>();
    for (const [id, receipt] of byId) {
      if (represented.has(id)) continue;
      if (receipt.status?.state !== "delivered" || this.tail.has(id)) {
        tail.push(receipt); retained.add(id);
      }
    }
    this.tail = retained;
    this.sourceRows = rows; this.receipts = receipts;
    this.painted = { rows: rows.map(row => ({ row, receipt: byId.get(row.id) })), tail };
    return this.painted;
  }

  clear(): void { this.tail.clear(); this.epoch = null; this.sourceRows = undefined; this.receipts = undefined; this.painted = { rows: [], tail: [] }; }
}
