import type { ChatAttachment } from "./gen/ChatAttachment";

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

export interface InboundBoundaryClaim {
  sendId: string;
  text: string;
  attachments?: ChatAttachment[];
}

export interface ConsumeInboundBoundary extends Omit<InboundBoundaryIdentity, "sessionId"> {
  claims: InboundBoundaryClaim[];
}

export interface InboundBoundaryReceipt extends InboundBoundaryIdentity {
  sendIds: string[];
  state: "consumed" | "released" | "refused_before_acceptance" | "unknown" | "ready";
}

export interface ChatBackendCompactReceipt {
  sessionId: string;
  compacted: boolean;
  summaryTokens?: number;
}
