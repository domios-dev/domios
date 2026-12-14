import os from "node:os";
import path from "node:path";
import {
  MIN_NODE_VERSION,
  OWNER_SUBSCRIPTION_SCOPE,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
  meetsMinVersion,
  validateExecutablePath,
} from "./environment.mjs";
import { RPC_ERROR } from "./protocol.mjs";
import { proveTranscriptAbsent } from "./transcriptStore.mjs";
import { holdsConversation } from "./transcriptWindow.mjs";

/** The bundled SDK and the person's Claude executable, or a refusal that names what is wrong. */
export async function loadPinnedSdk({ env, nodeVersion, fsPort, sdkLoader, fail }) {
  if (!meetsMinVersion(nodeVersion, MIN_NODE_VERSION)) {
    fail(`Node ${nodeVersion} does not satisfy minimum required >= ${MIN_NODE_VERSION}`);
  }
  const expectedVersion = env.DOMIOS_SDK_PINNED_VERSION || PINNED_SDK_VERSION;
  const expectedPackage = env.DOMIOS_SDK_PACKAGE || PINNED_SDK_PACKAGE;
  const executable = validateExecutablePath(env.DOMIOS_CLAUDE_EXECUTABLE || "", fsPort);
  if (!executable.ok) fail(executable.reason);

  let loaded;
  try {
    loaded = await sdkLoader();
  } catch (error) {
    const detail = error instanceof Error && error.message
      ? error.message
      : `Pinned SDK ${expectedPackage}@${expectedVersion} is unavailable`;
    fail(`${detail}; raw CLI fallback is forbidden`);
  }
  if (typeof loaded?.module?.query !== "function") fail(`Loaded ${expectedPackage} does not expose query()`);
  if (loaded.version && loaded.version !== expectedVersion) {
    fail(`SDK version mismatch: expected ${expectedVersion}, found ${loaded.version}`);
  }
  return {
    sdk: loaded.module,
    sdkVersion: loaded.version || expectedVersion,
    expectedPackage,
    executablePath: executable.path,
  };
}

/** A session is resumed only from its own transcript; a proven absence is told apart from an unreadable store. */
export async function requireRecordedSession({ env, threadId, cwd, launchScope, authState, fail }) {
  let recorded;
  try {
    recorded = await holdsConversation(env, { cwd, sessionId: threadId });
  } catch (error) {
    fail(
      RPC_ERROR.RUNTIME_UNAVAILABLE,
      `Cannot resume unproven Claude session '${threadId}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (recorded) return;
  const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const ownerScope = launchScope.subscriptionScope === OWNER_SUBSCRIPTION_SCOPE
    && !launchScope.configDirConflict
    && path.resolve(cwd) === path.resolve(launchScope.cwd)
    && authState.billingMode === "subscription"
    && authState.allowedForInference;
  const proof = ownerScope
    ? await proveTranscriptAbsent(configDir.normalize("NFC"), threadId)
    : { absent: false, reason: "outside_owner_scope" };
  if (proof.absent) {
    fail(RPC_ERROR.THREAD_NOT_FOUND, "Exact transcript is absent from the scoped session store", { threadId });
  }
  fail(
    RPC_ERROR.RUNTIME_UNAVAILABLE,
    `No persisted Claude transcript found for session '${threadId}'`,
    { diagnostic: proof.reason },
  );
}
