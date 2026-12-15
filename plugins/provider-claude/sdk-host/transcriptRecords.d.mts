export function unansweredTurnReplies(): (entry: unknown) => boolean;
export function withQueuedPrompt<T>(entry: T): T;
export function userMessageUuids(record: unknown): string[];
export type UserContentPart =
  | { kind: "text"; text: string }
  | { kind: "attachment"; tag: "img" | "doc"; mimeType: string };
export function splitMergedUserBlocks(
  raw: Record<string, unknown>,
  baseId: string,
  parts: readonly UserContentPart[],
): Array<{ id: string; content: string; attachments: Array<{ id: string; mimeType: string }> }> | null;
