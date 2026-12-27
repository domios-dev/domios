import { t } from "@codeterm/chat-core";
import { CommunicationRow, CommunicationGroupName, communicationNeedsAttention, communicationPreview } from "@codeterm/chat-ui";
import type { ReactNode } from "react";
import type { OutboundReportEntry } from "./ChatTranscriptRow";

function quiet(entry: OutboundReportEntry): boolean {
  const { taskOutcome, status, message } = entry.descriptor;
  return !taskOutcome?.transitionRejected && taskOutcome?.reportOutcome !== "stale_binding_conflict"
    && taskOutcome?.reportOutcome !== "block_proposed" && !/^(?:blocked|error|failed)$/i.test(status ?? "")
    && !communicationNeedsAttention({ id: entry.descriptor.reportId, type: "user", content: message });
}

export function OutboundReportGroups({ entries, render }: {
  entries: readonly OutboundReportEntry[];
  render: (entry: OutboundReportEntry) => ReactNode;
}) {
  const result: ReactNode[] = [];
  for (let index = 0; index < entries.length;) {
    let end = index + 1;
    if (quiet(entries[index]!)) while (end < entries.length && end - index < 32 && quiet(entries[end]!)) end += 1;
    const members = entries.slice(index, end);
    if (members.length === 1) result.push(render(members[0]!));
    else {
      const names = [...new Set(members.map(entry => entry.descriptor.recipient))];
      result.push(<CommunicationRow key={members[0]!.descriptor.reportId} outgoing keepMounted expanded={false} onToggle={() => {}}
        name={<CommunicationGroupName names={names.map(label => ({ label }))} count={members.length} />}
        label={t("Agent exchange")} preview={communicationPreview(members[members.length - 1]!.descriptor.message, t("Message"))}>
        {members.map(render)}
      </CommunicationRow>);
    }
    index = end;
  }
  return <>{result}</>;
}
