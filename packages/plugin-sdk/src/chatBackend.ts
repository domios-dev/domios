export interface InboundBoundaryIdentity {
  sessionId: string;
  bindingNonce: string;
  boundaryId: string;
  run: number;
  round: number;
  kind: "domios_result" | "idle";
  callId?: string;
  resultId?: string;
}

export interface InboundBoundary extends InboundBoundaryIdentity {
  state: "ready";
}

export interface ConsumeInboundBoundary extends Omit<InboundBoundaryIdentity, "sessionId"> {
  claims: {sendId: string; text: string}[];
}

export interface InboundBoundaryReceipt extends InboundBoundaryIdentity {
  sendIds: string[];
  state: "consumed" | "released" | "refused_before_acceptance" | "unknown" | "ready";
}
