import type { ChatMsg, RuntimeCommand } from "@codeterm/plugin-sdk";
import { object, text } from "./runtimeProtocol";
import { oneLine } from "./plainText";

type ReviewTarget = {type:"uncommittedChanges"} | {type:"baseBranch";branch:string} | {type:"commit";sha:string;title:null} | {type:"custom";instructions:string};
type Item = Record<string,unknown>;

/** What Codex reports when a review ended without any words from the reviewer. */
const NO_RESULT = "Reviewer failed to output a response.";
/** Enough of a text to recognise it again. */
const SAID_LIMIT = 200;

export const REVIEW_COMMAND: RuntimeCommand = {name:"review",description:"Review your uncommitted changes, a branch or a commit",
  argumentHint:"[branch NAME | commit SHA | your own instructions]"};

/** What follows `/review`; a string instead of a target says what to change. */
export function reviewTarget(argument: string): ReviewTarget | string {
  const instructions = argument.trim();
  if (!instructions) return {type:"uncommittedChanges"};
  const [kind,name,...more] = instructions.split(/\s+/);
  if (/^branch$/i.test(kind)) return name && !more.length ? {type:"baseBranch",branch:name}
    : "To compare with a branch, send only its name, for example /review branch main";
  const sha = !name || /^(?:[0-9a-f]{4,64}|HEAD(?:[~^]\d*)*)$/i.test(name);
  if (/^commit$/i.test(kind) && sha) return name && !more.length ? {type:"commit",sha:name,title:null}
    : "To review one commit, send only its number, for example /review commit 1a2b3c4";
  return {type:"custom",instructions};
}

export function isReviewTurn(error: {message:string;data?:unknown}): boolean {
  return error.message === "cannot steer a review turn"
    || object(object(object(error.data).codexErrorInfo).activeTurnNotSteerable).turnKind === "review";
}

function findings(item: Item): string | undefined {
  const said = text(item.review)?.trim() || text(object(item.reviewOutput).overallExplanation ?? object(item.reviewOutput).overall_explanation)?.trim();
  return item.type === "exitedReviewMode" && said && said !== NO_RESULT ? said : undefined;
}

/** The line that opens or closes a review. */
export function reviewWords(item: Item): string {
  if (item.type === "exitedReviewMode") return findings(item) || Object.keys(object(item.reviewOutput)).length ? "Review finished" : "The review ended without a result";
  const hint = oneLine(item.review ?? item.userFacingHint,300);
  return hint ? `Review started: ${hint}` : "Review started";
}

/** The beginning of Codex's own message, to tell whether it already carries the findings. */
export function saidStart(item: Item): string | undefined {
  return item.type === "agentMessage" ? text(item.text)?.trim().slice(0,SAID_LIMIT) : undefined;
}

/** The findings as Codex's answer, unless the message that follows the review already says them. */
export function findingsRow(item: Item, seq: number, next?: string): (ChatMsg & {id:string}) | undefined {
  const content = findings(item), id = text(item.id);
  if (!content || !id || next?.startsWith(content.slice(0,SAID_LIMIT).trim())) return undefined;
  return {id:`${id}:findings`,seq,type:"assistant",content};
}
