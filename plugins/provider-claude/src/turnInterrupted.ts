export interface TurnInterruptedEvent {
  reason?: string;
}

export function turnInterruptedBlock(
  event: TurnInterruptedEvent,
): { kind: string; data: Record<string, unknown> } {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "turn_interrupted",
      ...(event.reason ? { reason: event.reason } : {}),
    },
  };
}
