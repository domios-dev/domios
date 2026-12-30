import type { HostDeliveryRows } from "./hostDeliveryRows";

export class HostMessagePresentation {
  private rows = new Map<string, string | undefined>();
  private receipts = new Map<string, string>();
  private epoch: string | null = null;

  project(projection: HostDeliveryRows, epoch: string | null): ReadonlyMap<string, string> {
    const previous = this.epoch === epoch ? this.rows : new Map<string, string | undefined>();
    const next = new Map<string, string | undefined>(), receipts = new Map<string, string>();
    for (const { row, receipt } of projection.rows) {
      const key = (receipt ? this.receipts.get(receipt.id) : undefined)
        ?? (previous.has(row.id) ? previous.get(row.id) : receipt ? JSON.stringify(["receipt", receipt.id]) : undefined);
      next.set(row.id, key);
      if (receipt && key) receipts.set(receipt.id, key);
    }
    for (const receipt of projection.tail) {
      const key = this.receipts.get(receipt.id) ?? JSON.stringify(["receipt", receipt.id]);
      next.set(receipt.status?.send_id ?? receipt.id, key); receipts.set(receipt.id, key);
    }
    this.rows = next; this.receipts = receipts; this.epoch = epoch;
    return new Map([...next].filter((entry): entry is [string, string] => entry[1] !== undefined));
  }
}
