import { DEV_BUILD } from "./devBuild";

export const EVENT_STREAM_READY = "codeterm-event-stream-ready";
export const EVENT_STREAM_APPLICATION_READY = "codeterm-event-stream-application-ready";
export const EVENT_STREAM_LOST = "codeterm-event-stream-lost";
let version = 0;
let currentStreamId: string | null = null;
let applicationFrameReceived = false;
let firstConnectedAt: number | undefined;
let firstCatalogueAt: number | undefined;

export function eventStreamVersion(): number { return version; }

export function currentEventStreamId(): string | null { return currentStreamId; }

export function hasEventStreamApplicationFrame(): boolean { return applicationFrameReceived; }

export function acknowledgeEventStreamApplicationFrame(): void {
  if (applicationFrameReceived) return;
  applicationFrameReceived = true;
  window.dispatchEvent(new Event(EVENT_STREAM_APPLICATION_READY));
}

export function setEventStreamId(streamId: string | null): void {
  currentStreamId = streamId;
  applicationFrameReceived = streamId != null;
  if (streamId) {
    signalEventStreamReady();
  }
}

export function signalEventStreamReady(): void {
  firstConnectedAt ??= performance.now();
  version++;
  window.dispatchEvent(new Event(EVENT_STREAM_READY));
}

export function signalEventStreamLost(): void {
  currentStreamId = null;
  applicationFrameReceived = false;
  window.dispatchEvent(new Event(EVENT_STREAM_LOST));
}

export function recordProviderCatalogueResponse(providerCount: number): void {
  if (!DEV_BUILD || firstConnectedAt === undefined || firstCatalogueAt !== undefined) return;
  firstCatalogueAt = performance.now();
  console.debug(`[provider-catalogue] first response ${(firstCatalogueAt - firstConnectedAt).toFixed(0)}ms after event-stream ready (${providerCount} providers)`);
  performance.measure("provider-catalogue:first-response", { start: firstConnectedAt, end: firstCatalogueAt });
}
