export type BackgroundProcessAuthority = Pick<import("../../gen/BackgroundProcessSnapshot").BackgroundProcessSnapshot, "rootThreadId" | "bindingNonce" | "epoch">;

export type BackgroundProcessChild = {
  command: string;
  osPid?: number;
};

export type BackgroundProcessEntry = import("../../gen/BackgroundProcessEntry").BackgroundProcessEntry & {
  parentOsPid?: number;
  children?: BackgroundProcessChild[];
};

export type BackgroundProcessSnapshot = import("../../gen/BackgroundProcessSnapshot").BackgroundProcessSnapshot;

export type ProviderBackgroundWorkTarget = {
  sessionId: string;
  bindingNonce: string;
  taskId: string;
  runToken?: string;
  handleGeneration?: number;
};

export type BackgroundStopRequestStatus = "pending" | "unconfirmed" | "written";

export function providerBackgroundOutputSuffix({
  sessionId,
  bindingNonce,
  taskId,
  runToken,
  handleGeneration,
}: ProviderBackgroundWorkTarget): string {
  const query = new URLSearchParams({ sessionId, bindingNonce, taskId });
  if (runToken) query.set("runToken", runToken);
  if (typeof handleGeneration === "number" && Number.isSafeInteger(handleGeneration) && handleGeneration > 0) {
    query.set("handleGeneration", String(handleGeneration));
  }
  return `/agent/background-work?${query}`;
}

export type BackgroundStopResult =
  | { status: "stopped"; snapshot: BackgroundProcessSnapshot }
  | { status: "degraded"; reason: "attributionUnavailable" | "exitUnconfirmed" };

export function backgroundProcessesSuffix(authority: BackgroundProcessAuthority): string {
  const query = new URLSearchParams({
    rootThreadId: authority.rootThreadId,
    bindingNonce: authority.bindingNonce,
    epoch: String(authority.epoch),
  });
  return `/agent/runtime/background-processes?${query}`;
}
