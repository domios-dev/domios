import type { RuntimeCommand } from "@codeterm/plugin-sdk";
import { text } from "./runtimeProtocol";
import { oneLine } from "./plainText";

type ReviewTarget = {type:"uncommittedChanges"} | {type:"baseBranch";branch:string} | {type:"commit";sha:string;title:null} | {type:"custom";instructions:string};

/** What Codex reports when a review ended without any words from the reviewer. */
const NO_RESULT = "Reviewer failed to output a response.";

export const REVIEW_COMMAND: RuntimeCommand = {name:"review",description:"Review your uncommitted changes, a branch or a commit",
  argumentHint:"[branch NAME | commit SHA | your own instructions]"};

/** What follows `/review`; a string instead of a target says what is missing. */
export function reviewTarget(argument: string): ReviewTarget | string {
  const words = argument.trim();
  if (!words) return {type:"uncommittedChanges"};
  if (/^branch$/i.test(words)) return "Add the branch to compare with, for example /review branch main";
  if (/^commit$/i.test(words)) return "Add the commit to review, for example /review commit 1a2b3c4";
  const branch = /^branch\s+(\S+)$/i.exec(words)?.[1];
  if (branch) return {type:"baseBranch",branch};
  const sha = /^commit\s+([0-9a-f]{4,64}|HEAD(?:[~^]\d*)*)$/i.exec(words)?.[1];
  return sha ? {type:"commit",sha,title:null} : {type:"custom",instructions:words};
}

/** The line that opens or closes a review; the findings follow as Codex's own message. */
export function reviewWords(item: Record<string,unknown>): string {
  const said = text(item.review)?.trim() ?? "";
  if (item.type === "enteredReviewMode") return said ? `Review started: ${oneLine(said,300)}` : "Review started";
  return said === NO_RESULT ? "The review ended without a result" : "Review finished";
}
