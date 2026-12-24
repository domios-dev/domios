import { typedCommandText } from "./commandEcho";
import { timestampMs } from "./time";
import type { NormalizedChatMessage } from "./types";

const LOCAL_COMMAND_STDOUT = /^\s*<local-command-stdout>[\s\S]*<\/local-command-stdout>\s*$/;

function isCompactionBoundary(row: NormalizedChatMessage): boolean {
  return row.timelineMarker?.kind === "context_compaction" || row.systemSubtype === "compact_boundary";
}

function isCompactionSummary(row: NormalizedChatMessage): boolean {
  return row.systemSubtype === "compact_summary" || row.isCompactSummary === true;
}

function isCompactCommand(row: NormalizedChatMessage): boolean {
  if (row.type !== "user" || row.attachments?.length) return false;
  const text = (typedCommandText(row.content) ?? row.content).trim();
  return text === "/compact" || text.startsWith("/compact ");
}

export function followsCompactCommand(row: NormalizedChatMessage, previous: NormalizedChatMessage | undefined): boolean {
  return isCompactionBoundary(row) && previous != null
    && previous.sourceSessionId === row.sourceSessionId && previous.inheritedFromSessionId === row.inheritedFromSessionId
    && isCompactCommand(previous);
}

function isLocalCommandStdout(row: NormalizedChatMessage): boolean {
  if (row.tagName === "local-command-stdout") return true;
  return row.type === "user" && !row.attachments?.length && LOCAL_COMMAND_STDOUT.test(row.content);
}

interface CompactionCluster {
  sessionId: string | undefined;
  rows: NormalizedChatMessage[];
  boundary: NormalizedChatMessage | null;
  summary: NormalizedChatMessage | null;
  command: NormalizedChatMessage | null;
  hasStdout: boolean;
}

function flushCluster(cluster: CompactionCluster, output: NormalizedChatMessage[]): void {
  if (!cluster.boundary && !cluster.summary) {
    output.push(...cluster.rows);
    return;
  }
  const base = cluster.boundary ?? cluster.summary!;
  const summarySource = cluster.summary
    ?? (cluster.boundary?.isCompactSummary && cluster.boundary.content.trim() ? cluster.boundary : null);
  const summaryText = summarySource?.content.trim() ? summarySource.content : null;

  let earliestTs: NormalizedChatMessage["timestamp"];
  let earliestMs = Infinity;
  let latestTs: NormalizedChatMessage["timestamp"];
  let latestMs = -Infinity;
  let minSeq: number | undefined;
  let maxSeq: number | undefined;
  for (const row of cluster.rows) {
    const ms = timestampMs(row.timestamp);
    if (ms != null) {
      if (ms < earliestMs) {
        earliestMs = ms;
        earliestTs = row.timestamp;
      }
      if (ms >= latestMs) {
        latestMs = ms;
        latestTs = row.timestamp;
      }
    }
    if (typeof row.seq === "number") {
      minSeq = minSeq == null ? row.seq : Math.min(minSeq, row.seq);
      maxSeq = maxSeq == null ? row.seq : Math.max(maxSeq, row.seq);
    }
  }

  const autoCompacted = cluster.boundary?.fromContext === "auto_compact";
  if (cluster.command && !autoCompacted) {
    output.push({
      ...cluster.command,
      ...(earliestTs !== undefined ? { timestamp: earliestTs } : {}),
      ...(minSeq !== undefined ? { seq: minSeq } : {}),
    });
  }

  const compacted: NormalizedChatMessage = {
    ...base,
    type: "system",
    systemSubtype: "compact_boundary",
    timelineMarker: { kind: "context_compaction" },
    content: summaryText ?? (base.content || "Context compacted"),
    ...(latestTs !== undefined ? { timestamp: latestTs } : {}),
    ...(maxSeq !== undefined ? { seq: maxSeq } : {}),
  };
  if (summaryText) {
    compacted.isCompactSummary = true;
    compacted.collapsed = true;
  } else {
    delete compacted.isCompactSummary;
    delete compacted.collapsed;
  }
  output.push(compacted);
}

/**
 * Folds stored or live compaction rows (boundary, summary, /compact command, and its local-command-stdout)
 * into at most the person's /compact row followed by one context_compaction divider carrying the summary.
 */
export function foldCompactionRows(rows: NormalizedChatMessage[]): NormalizedChatMessage[] {
  let hasCompaction = false;
  for (const row of rows) {
    if (isCompactionBoundary(row) || isCompactionSummary(row)) {
      hasCompaction = true;
      break;
    }
  }
  if (!hasCompaction) return rows;

  const output: NormalizedChatMessage[] = [];
  let cluster: CompactionCluster | null = null;

  const close = () => {
    if (!cluster) return;
    flushCluster(cluster, output);
    cluster = null;
  };

  for (const row of rows) {
    const boundary = isCompactionBoundary(row);
    const summary = !boundary && isCompactionSummary(row);
    const command = !boundary && !summary && isCompactCommand(row);
    const stdout = !boundary && !summary && !command && isLocalCommandStdout(row);

    if (stdout) {
      if (cluster && cluster.sessionId === row.sourceSessionId && cluster.command && !cluster.hasStdout) {
        cluster.rows.push(row);
        cluster.hasStdout = true;
        continue;
      }
      close();
      output.push(row);
      continue;
    }

    if (!boundary && !summary && !command) {
      close();
      output.push(row);
      continue;
    }

    if (cluster) {
      const sameSession = cluster.sessionId === row.sourceSessionId;
      // A slow live /compact (> 60s) can coexist with the CLI's stored <command-name>/compact record.
      const duplicateCommandEcho = command
        && sameSession
        && cluster.command !== null
        && (cluster.boundary !== null || cluster.summary !== null)
        && typedCommandText(cluster.command.content) === null
        && typedCommandText(row.content) !== null;
      if (duplicateCommandEcho) {
        cluster.rows.push(row);
        continue;
      }
      const startsNext = !sameSession
        || (command && cluster.command !== null)
        || (summary && cluster.summary !== null)
        || (boundary && cluster.boundary !== null && (cluster.summary !== null || cluster.command !== null || cluster.hasStdout));
      if (startsNext) close();
    }

    if (!cluster) {
      cluster = {
        sessionId: row.sourceSessionId,
        rows: [],
        boundary: null,
        summary: null,
        command: null,
        hasStdout: false,
      };
    }

    cluster.rows.push(row);
    if (boundary) {
      // Preserve summary text if an earlier live boundary carried it and a stored boundary overwrote it.
      if (cluster.boundary?.isCompactSummary && !row.isCompactSummary && !cluster.summary) {
        cluster.summary = cluster.boundary;
      }
      cluster.boundary = row;
    } else if (summary) {
      cluster.summary = row;
    } else if (command) {
      cluster.command = row;
    }
  }

  close();
  return output;
}
