import { runtimeStoredRecords } from "../src/runtimeStoredHistory";
import { checkStoredPositions } from "../../provider-shared/tests/storedPositions";
checkStoredPositions("claude", runtimeStoredRecords);
