import type {AgentEvent, JsonValue, RuntimeContext} from "@codeterm/plugin-sdk";

const object = (value:unknown):Record<string,JsonValue> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string,JsonValue> : {};

/** This agent reads a prompt sent during its turn inside that turn. */
export interface PromptSteering {
  boundary:string[];
  /** Progress, within the current turn, towards proof that the model read each joined prompt. */
  reads:Map<string,"boundary"|"output"|"read">;
}

function release(value:unknown):number[]|undefined {
  return typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value.split(".").map(Number) : undefined;
}

/** The profile declares it per release; a version the agent did not report exactly declares nothing. */
export function promptSteering(ctx:RuntimeContext, reportedVersion:unknown):PromptSteering|undefined {
  const declared=object(object(ctx.providerSettings).midTurnPrompt);
  const first=release(declared.minVersion), own=release(reportedVersion);
  if (!first || !own || typeof declared.replyBoundary !== "string" || !declared.replyBoundary) return undefined;
  const differs=first.findIndex((part,index)=>part !== own[index]);
  return differs < 0 || own[differs] > first[differs]
    ? {boundary:declared.replyBoundary.split("."),reads:new Map()} : undefined;
}

function endsReply(update:Record<string,JsonValue>, boundary:readonly string[]):boolean {
  if (update.sessionUpdate !== "usage_update") return false;
  let value:JsonValue|undefined=update._meta;
  for (const key of boundary) value=object(value)[key];
  return value !== undefined && value !== null;
}

/**
 * A reply already under way when the agent accepted the prompt may end once without having read it.
 * Output after that boundary, or a second boundary, comes from a model call that included the prompt.
 * A tool call right after a boundary still belongs to the reply that just ended.
 *
 * A prompt left unread by a stopped turn stands in the agent's conversation before the next prompt, so
 * the first reply of a later turn in the same process includes it. That takes the later turn's own
 * output and then its boundary: a late boundary alone may still belong to the stopped reply.
 */
export function readEvidence(ctx:RuntimeContext, steering:PromptSteering, update:Record<string,JsonValue>, sequence:number|undefined, turnId:string):AgentEvent[] {
  const boundary=endsReply(update,steering.boundary);
  const output=update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk";
  if (!boundary && !output || sequence === undefined || !ctx.threadId) return [];
  const events:AgentEvent[]=[];
  for (const {sendId,turnId:joined,acceptedAfterSequence} of ctx.streamWindow?.turnRequests ?? []) {
    if (acceptedAfterSequence === undefined || sequence <= acceptedAfterSequence) continue;
    const progress=steering.reads.get(sendId);
    if (progress === "read" || !ctx.claimedSends.some(claim=>claim.sendId === sendId && claim.threadId === ctx.threadId)) continue;
    if (joined === turnId ? progress === "boundary" : progress === "output" && boundary) {
      steering.reads.set(sendId,"read");
      events.push({kind:"sendEvidence",threadId:ctx.threadId,sendId,turnId:joined});
    } else if (joined !== turnId) {
      if (output) steering.reads.set(sendId,"output");
    } else if (boundary) steering.reads.set(sendId,"boundary");
  }
  return events;
}
