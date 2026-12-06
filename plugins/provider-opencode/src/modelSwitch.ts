import { type HostIoSteps } from "@codeterm/plugin-sdk";
import type { SessionModelTranscriptBoundary } from "@codeterm/plugin-sdk";
import { opencodeDbPath } from "./helpers";
import { detectSessionModelAfterBoundaryInDb, modelSwitchBoundaryInDb } from "./sessionStore";

export const modelSwitch = {
  *sessionModelTranscriptBoundary(_cwd: string, sessionId: string): HostIoSteps<SessionModelTranscriptBoundary | null> {
    const db = opencodeDbPath();
    if (!db || !(yield* host.io.fs.fileExists(db))) return null;
    return yield* modelSwitchBoundaryInDb(db, sessionId);
  },

  *detectSessionModelAfterBoundary(_cwd: string, sessionId: string, boundary: SessionModelTranscriptBoundary): HostIoSteps<string | null> {
    const db = opencodeDbPath();
    const timestamp = Number(boundary.lastEntryTimestamp);
    if (!boundary.boundaryFound || !Number.isFinite(timestamp) || !db || !(yield* host.io.fs.fileExists(db))) return null;
    return yield* detectSessionModelAfterBoundaryInDb(db, sessionId, timestamp, boundary.lastEntryUuid ?? "");
  },
};
