import type { ChatTranscriptIndex } from "./chatMountedTranscript";

const CARD_SELECTOR = ".ct-communication, .ct-edit-summary";

export function rememberChatCardKinds(rows: readonly HTMLElement[], kinds: Map<string, boolean>): void {
  for (const row of rows) {
    const id = row.dataset.chatWindowRow;
    if (id != null) kinds.set(id, row.querySelector(CARD_SELECTOR) != null);
  }
}

export function syncChatCardEdges(rows: readonly HTMLElement[], transcript: ChatTranscriptIndex, kinds: ReadonlyMap<string, boolean>): boolean {
  let changed = false;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const position = transcript.byId.get(row.dataset.chatWindowRow!);
    const before = index === 0 && position != null && position > 0
      && kinds.get(transcript.messages[position - 1].id) === true;
    const after = index === rows.length - 1 && position != null && position + 1 < transcript.messages.length
      && kinds.get(transcript.messages[position + 1].id) === true;
    if (row.hasAttribute("data-card-before") !== before) {
      row.toggleAttribute("data-card-before", before);
      changed = true;
    }
    if (row.hasAttribute("data-card-after") !== after) {
      row.toggleAttribute("data-card-after", after);
      changed = true;
    }
  }
  return changed;
}
