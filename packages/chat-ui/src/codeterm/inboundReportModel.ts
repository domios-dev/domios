import { decodeCliMessageText } from "./messageText";

export interface InboundReportDescriptor {
  task?: string;
  status?: string;
  sha?: string;
  /** The free-form message below the structured block, verbatim. */
  body: string;
}

// Only host envelope metadata belongs to the card header; the report body is Markdown.
export function parseInboundReport(text: string): InboundReportDescriptor {
  const lines = decodeCliMessageText(text).split("\n");
  const metadata: Record<string, string> = {};
  let cut = 0;
  for (; cut < lines.length; cut += 1) {
    const match = /^(task|status|branch|sha):\s*(.*)$/.exec(lines[cut]);
    if (!match) break;
    metadata[match[1]] = match[2].trim();
  }
  return { task: metadata.task, status: metadata.status, sha: metadata.sha,
    body: lines.slice(cut).join("\n").trim() };
}

