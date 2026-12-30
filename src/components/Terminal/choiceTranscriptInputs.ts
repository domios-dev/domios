import { DsBlockScanner, parseDsBlocks, transcriptProseTailChange, type DsSegment, type NormalizedChatMessage, type TranscriptState } from "@codeterm/chat-core";

export interface ChoiceInputMessage extends NormalizedChatMessage { firstRunChoice?: boolean }
const snapshots = new WeakMap<readonly NormalizedChatMessage[], readonly ChoiceInputMessage[]>();

function choiceFacts(segments: readonly DsSegment[]) {
  const choices = segments.flatMap(segment => segment.type === "block" && segment.block.kind === "choice" ? [segment.block] : []);
  return { content: JSON.stringify(choices), firstRunChoice: choices.some(choice => choice.variant === "first-run") };
}

/** Prose is not a choice input. Only the changing tail's scanner sees streamed bytes. */
export class ChoiceTranscriptInputs {
  private inputs: readonly ChoiceInputMessage[] = [];
  private byId = new Map<string, number>();
  private tail: { id: string; scanner: DsBlockScanner } | undefined;
  private previous: { messages: readonly NormalizedChatMessage[]; transcript: TranscriptState; dependencies: readonly unknown[] } | undefined;
  private rowInputs = new Map<string, { message: NormalizedChatMessage; input: ChoiceInputMessage }>();
  private previousRows: readonly NormalizedChatMessage[] | undefined;
  private projectedRows: readonly ChoiceInputMessage[] = [];

  projectRows(messages: readonly NormalizedChatMessage[]): void {
    if (this.previousRows === messages) return;
    const rows = new Map<string, { message: NormalizedChatMessage; input: ChoiceInputMessage }>(), inputs: ChoiceInputMessage[] = [];
    for (const message of messages) {
      if (message.type !== "assistant" && message.type !== "user") continue;
      const previous = this.rowInputs.get(message.id);
      let input = previous?.message === message ? previous.input : undefined;
      if (!input && message.type === "user") input = message;
      if (!input) {
        let facts: ReturnType<typeof choiceFacts>;
        if (!message.content.includes("<ds-choice")) facts = { content: "[]", firstRunChoice: false };
        else {
          const previousScanner = this.tail?.id === message.id ? this.tail.scanner : undefined;
          const scanner = previousScanner && message.content.startsWith(previousScanner.text)
            ? previousScanner.fork() : new DsBlockScanner({ id: message.id, trusted: true });
          scanner.append(message.content.slice(scanner.text.length));
          this.tail = { id: message.id, scanner }; facts = choiceFacts(scanner.segments);
        }
        const old = previous?.input;
        input = old && old.type === message.type && old.content === facts.content && old.firstRunChoice === facts.firstRunChoice
          && old.sourceSessionId === message.sourceSessionId && old.sourceMessageId === message.sourceMessageId
          && old.contextEpoch === message.contextEpoch && old.timestamp === message.timestamp ? old : { ...message, ...facts };
      }
      inputs.push(input); rows.set(message.id, { message, input });
    }
    if (inputs.length !== this.projectedRows.length || inputs.some((input, index) => input !== this.projectedRows[index])) this.projectedRows = inputs;
    this.rowInputs = rows; this.previousRows = messages;
    this.remember(messages, this.projectedRows);
  }

  project(messages: readonly NormalizedChatMessage[], transcript: TranscriptState, dependencies: readonly unknown[]): void {
    const previous = this.previous;
    const sameDependencies = previous && dependencies.length === previous.dependencies.length
      && dependencies.every((value, index) => value === previous.dependencies[index]);
    if (sameDependencies && previous.messages === messages && previous.transcript === transcript) return;
    const tail = sameDependencies ? transcriptProseTailChange(previous.transcript, transcript) : undefined;
    const inputs = tail ? this.updateTail(tail.prevTail, tail.nextTail) : this.reset(messages);
    this.remember(messages, inputs);
    this.previous = { messages, transcript, dependencies };
  }

  reset(messages: readonly NormalizedChatMessage[]): readonly ChoiceInputMessage[] {
    this.byId = new Map();
    this.tail = undefined;
    this.inputs = messages.flatMap(message => {
      if (message.type !== "assistant" && message.type !== "user") return [];
      const input = message.type === "assistant" ? { ...message, ...choiceFacts(message.content.includes("<ds-choice") ? parseDsBlocks(message.content) : []) } : message;
      return [input];
    });
    this.inputs.forEach((message, index) => this.byId.set(message.id, index));
    return this.inputs;
  }

  updateTail(previous: NormalizedChatMessage, next: NormalizedChatMessage): readonly ChoiceInputMessage[] {
    const index = this.byId.get(previous.id);
    if (index === undefined || next.type !== "assistant") return this.inputs;
    let scanner = this.tail?.id === previous.id && this.tail.scanner.text === previous.content
      ? this.tail.scanner.fork() : new DsBlockScanner({ id: next.id, trusted: true });
    if (!next.content.startsWith(scanner.text)) scanner = new DsBlockScanner({ id: next.id, trusted: true });
    scanner.append(next.content.slice(scanner.text.length));
    this.tail = { id: next.id, scanner };
    const facts = choiceFacts(scanner.segments);
    const prior = this.inputs[index];
    if (facts.content === prior.content && facts.firstRunChoice === prior.firstRunChoice) return this.inputs;
    const inputs = this.inputs.slice();
    inputs[index] = { ...prior, ...facts };
    this.inputs = inputs;
    return inputs;
  }

  remember(rows: readonly NormalizedChatMessage[], inputs: readonly ChoiceInputMessage[]): void {
    snapshots.set(rows, inputs);
  }
}

export function choiceInputsForMessages(messages: readonly NormalizedChatMessage[]): readonly ChoiceInputMessage[] {
  let inputs = snapshots.get(messages);
  if (!inputs) {
    const selector = new ChoiceTranscriptInputs();
    inputs = selector.reset(messages);
    selector.remember(messages, inputs);
  }
  return inputs;
}
