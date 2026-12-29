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
