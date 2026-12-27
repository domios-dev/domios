import { useState } from "react";
import type { DropdownMenuItem } from "../shared/DropdownMenu";
import { NeighborReceiveHere } from "./NeighborReceiveHere";
import type { NeighborRuntimeClient, ReceiverState } from "./neighborRuntimeClient";
import { notReceivingReason } from "./useReceiverState";
import { receiverOpenItem } from "./neighborReceiverLocation";
import { receiverLocation } from "./neighborReceiverLocationModel";
import { t } from "../../i18n";

export type FriendReceiveOperation = "set" | "reset";

/** Where one friend's messages arrive, in the few words a row or a header has room for. */
export function friendReceivingLine(receiver: ReceiverState | null): string {
  if (!receiver) return t("concierge location unknown");
  if (receiver.receiving_here) return t("receiving here");
  const reason = notReceivingReason(receiver);
  if (reason) return t("not receiving · {reason}", { reason });
  if (receiver.receiving_enabled) {
    const machine = receiver.receiver_machine_label ?? t("another machine");
    return receiverLocation(receiver).online === false
      ? t("offline on {machine}", { machine })
      : t("receiving on {machine}", { machine });
  }
  if (receiver.receiver_machine_label) return t("not receiving · concierge on {machine}", { machine: receiver.receiver_machine_label });
  if (receiver.revision === 0) return t("concierge machine not chosen");
  return t("not receiving");
}


export function friendReceiveItems(receiver: ReceiverState | null, open: (operation: FriendReceiveOperation) => void): DropdownMenuItem[] {
  if (!receiver) return [];
  const openItem = !receiver.receiving_here ? receiverOpenItem(receiver, receiver.receiver_machine_label ?? t("concierge machine")) : null;
  return [
    ...(openItem ? [openItem] : []),
    ...(!receiver.receiving_here ? [{ label: t("Receive this friend here"), onClick: () => open("set") }] : []),
    ...(receiver.receiving_here ? [{ label: t("Stop receiving this friend"), onClick: () => open("reset") }] : []),
  ];
}

/** The open confirmation of one friend's receiving, wherever its action was chosen. */
export interface FriendReceiveRequest { friendship: string; operation: FriendReceiveOperation }
export function useFriendReceiveRequest() {
  const [request, setRequest] = useState<FriendReceiveRequest | null>(null);
  return { request, open: (friendship: string, operation: FriendReceiveOperation) => setRequest({ friendship, operation }), close: () => setRequest(null) };
}

/** One friend's confirmation, through the shared receive component; only this friend moves. */
export function FriendReceiveConfirm({ request, receiver, friendName, targetMachine, client, onClose }: {
  request: FriendReceiveRequest; receiver: ReceiverState; friendName: string; targetMachine?: string; client: NeighborRuntimeClient; onClose: () => void;
}) {
  return <NeighborReceiveHere key={`${request.friendship}:${request.operation}`} friendship={request.friendship} client={client} receiver={receiver} friendName={friendName} targetMachine={targetMachine}
    operation={request.operation} initiallyOpen onClose={onClose}
    onReceive={(revision, decision) => decision ? client.receiveFriend(request.friendship, revision, request.operation, decision) : client.receiveFriend(request.friendship, revision, request.operation)} />;
}
