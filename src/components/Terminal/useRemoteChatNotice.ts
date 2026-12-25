import { useMemo, useRef, useState } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { readRemoteChatStatus, setRemoteChatFailure, useRemoteChatStatus } from "../../lib/remoteChatStatus";
import { isRemoteMessageAttachmentRefusal, remoteChatFailure, remoteMachineName } from "../../lib/remoteChatState";
import type { Tab } from "../../lib/types";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { reconcileTrackedChatMessages } from "./chatSendStatus";
import { isWaitingForRemotePeer, type DeliverySend } from "./chatDeliveryModel";
import { remoteViewerSendUnavailableReason, remoteViewerWaitState } from "./remoteViewerStatus";
import type { RemoteViewerConnection } from "./useRemoteViewerConnection";

const disclosures = new Map<string, boolean>();

export function useRemoteChatNotice(tabId: string, tab: Tab | null | undefined, sends: readonly DeliverySend[], connection?: RemoteViewerConnection) {
  const fallbackPeerId = tab?.remote_peer_id ?? parseCompositeTabId(tabId)?.peerId;
  const fallback = useRemoteChatStatus(tabId, fallbackPeerId);
  const peer = connection ? connection.peer : fallback.peer;
  const rawFailure = connection ? connection.failure : fallback.failure;
  const failure = isRemoteMessageAttachmentRefusal(rawFailure) ? undefined : rawFailure;
  const peerId = connection?.peerId ?? fallbackPeerId;
  const state = connection ? connection.state : fallback.state;
  const pending = peerId
    ? sends.filter(send => !send.dismissed && send.remoteFailure
      && !isRemoteMessageAttachmentRefusal(send.remoteFailure) && !isWaitingForRemotePeer(send))
    : [];
  const delivery = pending[0]?.remoteFailure;
  const [, renderDisclosure] = useState(0);
  const expanded = disclosures.has(tabId);
  const [checking, setChecking] = useState(false);
  const checkInFlight = useRef(false);

  const checkDelivery = useLatestCallback(async (resend: (id: string) => Promise<void>) => {
    if (!peerId || checkInFlight.current) return;
    checkInFlight.current = true;
    setChecking(true);
    try {
      const statuses = await reconcileTrackedChatMessages(tabId);
      if (readRemoteChatStatus(tabId, peerId).failure === failure) setRemoteChatFailure(tabId);
      for (const send of pending) {
        if (send.remoteFailure?.neverWritten !== true || statuses.some(item => item.correlationId === send.correlationId)) continue;
        if (readRemoteChatStatus(tabId, peerId).state) break;
        await resend(send.id);
      }
    } catch (error) {
      setRemoteChatFailure(tabId, remoteChatFailure(error));
    } finally {
      checkInFlight.current = false;
      setChecking(false);
    }
  }, [tabId]);

  const toggle = useLatestCallback(() => {
    disclosures.delete(tabId);
    if (!expanded) {
      if (disclosures.size >= 128) disclosures.delete(disclosures.keys().next().value!);
      disclosures.set(tabId, true);
    }
    renderDisclosure(value => value + 1);
  }, [tabId]);

  const blocked = peer?.presence != null && peer.presence !== "online";
  const deliveryState = delivery?.state === "unreachable" ? "generic"
    : delivery?.state === "reconnecting" ? null : delivery?.state;
  const effectiveState = state ?? deliveryState ?? null;
  const machine = connection ? connection.machine : remoteMachineName(peerId ?? "", peer?.name, tab?.remote_peer_name);
  const connectionState = connection ? connection.connectionState
    : (state ?? (tab?.remote_channels?.chat === "reconnecting" ? "reconnecting" : null));
  const sendUnavailableReason = connection ? connection.sendUnavailableReason
    : remoteViewerSendUnavailableReason(connectionState, machine);
  const waitState = peerId ? remoteViewerWaitState(connectionState) : null;
  const canFlushWaiting = Boolean(
    peerId && connectionState === null && !effectiveState && !blocked
    && (connection ? connection.peerVerifiedOnline : peer?.presence === "online"),
  );
  const effectiveFailure = failure ?? delivery;
  const canRetrySend = Boolean(delivery && !(connection ? connection.connectionState : state));
  const pendingSend = Boolean(delivery);

  return useMemo(() => ({
    peerId,
    blocked,
    state: effectiveState,
    connectionState,
    sendUnavailableReason,
    waitState,
    canFlushWaiting,
    failure: effectiveFailure,
    machine,
    canRetrySend,
    pendingSend,
    checking,
    expanded,
    toggle,
    checkDelivery,
  }), [peerId, blocked, effectiveState, connectionState, sendUnavailableReason, waitState, canFlushWaiting, effectiveFailure, machine, canRetrySend, pendingSend, checking, expanded, toggle, checkDelivery]);
}
