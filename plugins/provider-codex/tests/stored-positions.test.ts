import { runtimeStoredRecords, runtimeStoredHistory } from "../src/runtimeStoredHistory";
import { checkStoredPositions } from "../../provider-shared/tests/storedPositions";
checkStoredPositions("codex", runtimeStoredRecords, runtimeStoredHistory);
