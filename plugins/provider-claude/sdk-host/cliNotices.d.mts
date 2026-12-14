export interface StoredInterruption { reason?: string }
export interface StoredNoticeRow {
  id: string;
  type: "system" | "status";
  systemSubtype: string;
  content: string;
  toolInput?: { reason: string };
  timestamp?: string;
}
export function isTaskNotification(record: object, content: string): boolean;
export function isQueuedTaskNotification(attachment: object, prompt: string): boolean;
export function taskNotificationLabel(content: string): string;
export function parseTurnInterruptedText(text: string): StoredInterruption | null;
export function interruptionIn(
  record: object, content: unknown,
): { standalone?: StoredInterruption; trailing?: StoredInterruption; skipIndex?: number };
export function storedNotice(
  record: object, content: unknown, id: string, at?: string,
): { row?: StoredNoticeRow; after?: StoredNoticeRow; skipIndex?: number };
export function toolResultOutcome(record: object, block: object, resultText: string): {
  toolStatus: "interrupted" | "error" | "completed";
  toolResult?: string;
  toolInterrupted?: true;
  toolError: boolean;
  toolPairing: "paired";
};
