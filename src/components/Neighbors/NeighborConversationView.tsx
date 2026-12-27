import { useReadReceiptAnalytics } from "./useReadReceiptAnalytics";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, Check, CheckCheck, Flag, Paperclip } from "lucide-react";
import { ChatDaySeparator, formatMessageTime, ReplyQuote, RichMarkdown } from "@codeterm/chat-ui";
import { AccountAvatar } from "../Titlebar/AccountAvatar";
import { accountInitials } from "../Settings/accountModel";
import { useAccount } from "../Settings/useAccount";
import { Button } from "../shared/Button";
import { DropdownMenu } from "../shared/DropdownMenu";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { RowMenuButton } from "../shared/RowMenuButton";
import { BusyState } from "../shared/BusyState";
import { Loader } from "../shared/Loader";
import { ChatDeliveryState } from "../Terminal/ChatDeliveryState";
import { UI_PANEL } from "../shared/design";
import { ActivityDots } from "../shared/ActivityDots";
import { AgentIcon } from "../AgentIcon";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { tabActivity } from "../../lib/tabActivity";
import { uid } from "../../lib/uid";
import type { Tab } from "../../lib/types";
import { askGeneralAgent, focusTab, permissionInterviewTask, workspaceOfTab } from "./neighborAgent";
import type { NeighborClient } from "./neighborClient";
import { flagNeighborMessage, markNeighborRead, neighborConciergeClient, type HistoryEntry, type NeighborConciergeClient } from "./neighborConciergeClient";
import { flagLine, NeighborFlagDialog } from "./NeighborFlagDialog";
import { useNeighborReadReceipt } from "./useNeighborReadReceipt";
import { NOTIFY_CHOICES, useNeighborNotify } from "./neighborNotify";
import { pausedLine, setFriendPaused, theyPausedLine, usePausedFriends } from "./neighborPause";
import { activeWork, authorKind, CONCIERGE_WORK_LINE, conciergeWork, continuesGroup, conversationMessages, dayLabel, mergeHistory, readableBody, receiptMark, refusalLine, shownWork, speaker, type ConciergeWorkEntry, type OutgoingSend, type ReceiptMark } from "./neighborConversationModel";
import { openNeighborPage } from "./neighborFocus";
import { useNeighborGateway } from "./neighborGateways";
import { listedPaused, neighborName, type Neighbor } from "./neighborModel";
import { ConciergeRecoveryNotice } from "./NeighborPanel";
import { NeighborComposer } from "./NeighborComposer";
import { conciergeNeedsAttention, conciergeStatusLine, useConciergeStatus } from "./useConciergeStatus";
import { FINAL_REFUSALS, neighborRuntimeClient, NeighborRuntimeFailure, type NeighborRuntimeClient } from "./neighborRuntimeClient";
import { useNeighbors } from "./useNeighbors";
import { readNeighborCache, type CachedFriend } from "./neighborListCache";
import { useNeighborPermission } from "./useNeighborPermission";
import { TemplateShareCardView, useDismissedTemplateCards } from "../TeamTemplates/TemplateShareCardView";
import { isTemplateFileName } from "../../lib/teamTemplates/exchangeModel";
import { formatBytes, neighborFilesClient, NeighborFilesFailure, type NeighborFile, type NeighborFilesClient } from "./neighborFilesClient";
import { notReceivingReason, useReceiverState } from "./useReceiverState";
import { useNeighborStatus } from "./neighborStatusStore";
import { FriendReceiveConfirm, friendReceiveItems, useFriendReceiveRequest } from "./neighborFriendReceiving";
import { getLocale, msg, t, tp } from "../../i18n";

/** Your conversation with one Neighbor: what they asked, what you and your agents answered, and how it was delivered. */
export function NeighborConversationView({ friendship, enabled = true, client, runtimeClient = neighborRuntimeClient, conciergeClient = neighborConciergeClient, filesClient = neighborFilesClient, markRead = markNeighborRead, flagMessage = flagNeighborMessage }: {
  friendship: string; enabled?: boolean; client?: NeighborClient; runtimeClient?: NeighborRuntimeClient; conciergeClient?: NeighborConciergeClient; filesClient?: NeighborFilesClient;
  markRead?: (friendship: string, throughMessageId: string) => Promise<void>;
  flagMessage?: typeof flagNeighborMessage;
}) {
  const { model } = useAccount();
  const identity = model.kind === "signed_in" ? model.identity.uid : null;
  const neighbors = useNeighbors(identity, client);
  // The remembered friend opens the conversation at once; the fresh list fills in limits and status behind it.
  const cached = useMemo(() => readNeighborCache(identity), [identity]);
  const fresh = neighbors.list?.friends.find(entry => entry.friendship_id === friendship);
  const friend: ConversationFriend | undefined = fresh ?? (neighbors.list === null ? cached?.friends.find(entry => entry.friendship_id === friendship) : undefined);
  if (neighbors.error) {
    return <div className="neighbor-chat absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--ct-bg)]">
      <p role="status">{neighbors.error}</p>
      <Button size="sm" loading={neighbors.refreshing} onClick={() => void neighbors.refresh()}>Retry</Button>
    </div>;
  }
  if (!friend && neighbors.list === null) {
    return <div className="neighbor-chat absolute inset-0 flex items-center justify-center bg-[var(--ct-bg)]">
      <BusyState inline label={t("Loading conversation")} phase="work" />
    </div>;
  }
  // A removed friend keeps a readable history under the name we last knew them by.
  const removed = !friend;
  const shown: ConversationFriend = friend ?? cached?.friends.find(entry => entry.friendship_id === friendship)
    ?? { friendship_id: friendship, uid: friendship, displayName: t("Former Neighbor"), photoURL: null };
  const access = neighbors.list?.access ?? cached?.access;
  return <Conversation key={friendship} friend={shown} removed={removed} locked={access !== "paid"} enabled={enabled}
    runtimeClient={runtimeClient} conciergeClient={conciergeClient} filesClient={filesClient} markRead={markRead} flagMessage={flagMessage} onSent={neighbors.refresh} />;
}

/** A friend from the fresh list, or the remembered one while it loads. */
type ConversationFriend = CachedFriend & Partial<Omit<Neighbor, keyof CachedFriend>>;

const MESSAGE_LIMIT_BYTES = 32752;

function Conversation({ friend, removed, locked, enabled, runtimeClient, conciergeClient, filesClient, markRead, flagMessage, onSent }: {
  friend: ConversationFriend; removed: boolean; locked: boolean; enabled: boolean; runtimeClient: NeighborRuntimeClient; conciergeClient: NeighborConciergeClient;
  filesClient: NeighborFilesClient; markRead: (friendship: string, throughMessageId: string) => Promise<void>; flagMessage: typeof flagNeighborMessage; onSent: () => void;
}) {
  const name = neighborName(friend);
  const friendship = friend.friendship_id;
  const workspaces = useMuxSelector(state => state.workspaces);
  const tabs = useMuxSelector(state => state.tabs);
  // This friend's own receiver: another friend, or the account, may be received elsewhere.
  const receiver = useReceiverState(runtimeClient, enabled, friendship, friend.my_receiver);
  const machineLabel = useNeighborStatus(runtimeClient, enabled)?.machine_label;
  const receive = useFriendReceiveRequest();
  const { permission } = useNeighborPermission(runtimeClient, conciergeClient, friendship);
  // Files join their message by id; the list reloads whenever a transfer moves.
  const [files, setFiles] = useState<NeighborFile[]>([]);
  const [dismissedCards, dismissCard] = useDismissedTemplateCards();
  const filesGeneration = useRef(0);
  const reloadFiles = useCallback(() => {
    const current = ++filesGeneration.current;
    filesClient.list(friendship).then(value => { if (filesGeneration.current === current) setFiles(value.files); }, () => {});
  }, [filesClient, friendship]);
  useEffect(() => {
    reloadFiles();
    let stop: (() => void) | undefined;
    let live = true;
    void filesClient.onFilesChanged(changed => { if (changed === friendship) reloadFiles(); })
      .then(unlisten => { if (live) stop = unlisten; else unlisten(); });
    return () => { live = false; filesGeneration.current++; stop?.(); };
  }, [filesClient, friendship, reloadFiles]);
  // Their html and diagrams run only when the owner allowed interactive content from this friend.
  const friendInteractive = permission?.allow_interactive_content === true;
  const [checking, setChecking] = useState<string | null>(null);
  const [flagging, setFlagging] = useState<string | null>(null);
  const checkDelivery = (messageId: string) => {
    if (checking) return;
    setChecking(messageId); setError(null);
    void runtimeClient.deliveryStatus(messageId).then(() => loadLatest(),
      (failure: unknown) => setError(failure instanceof Error ? failure.message : t("Delivery could not be checked.")))
      .finally(() => setChecking(null));
  };
  const concierge = useConciergeStatus(runtimeClient, enabled)[friendship] ?? null;
  const tabStatuses = useMuxSelector(state => state.tabStatuses);
  const gatewayId = useNeighborGateway(friendship) ?? concierge?.gateway_tab ?? friend.gateway_tab ?? null;
  const conciergeTab: Tab | undefined = gatewayId ? tabs[gatewayId] : undefined;
  const tabWorking = enabled && conciergeTab !== undefined && tabActivity(conciergeTab, tabStatuses[conciergeTab.id]).kind === "working";
  const [stopping, setStopping] = useState(false);
  // Stopping goes through the runtime, so the entries it was handling come back as stopped.
  const stopConcierge = () => {
    if (stopping) return;
    setStopping(true);
    void conciergeClient.stopConcierge(friendship).then(() => loadLatest(),
      (failure: unknown) => setError(failure instanceof Error ? failure.message : t("Your concierge could not be stopped.")))
      .finally(() => setStopping(false));
  };
  const setUpWithGeneral = () => {
    void askGeneralAgent({ workspaces, tabs }, permissionInterviewTask({ name, friendshipId: friendship }))
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : t("The General Agent could not be reached.")));
  };
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  // Sent messages show at once; each becomes its history entry when that lands, keeping its bubble.
  const [outgoing, setOutgoing] = useState<OutgoingSend[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  // An ended friendship keeps its history readable but takes no new messages.
  const [historyEnded, setEnded] = useState(false);
  const ended = historyEnded || removed;
  const [error, setError] = useState<string | null>(null);
  // Until the first history read succeeds there is nothing to call empty: a loader, or its failure with a retry.
  const [historyFailure, setHistoryFailure] = useState<string | null>(null);
  const [notify, changeNotify] = useNeighborNotify(conciergeClient, friendship, friend.notify, setError);
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToEnd = useRef(true);
  // Only the first page sets the cursor for older messages; later refreshes only add new ones.
  const paged = useRef(false);

  const loadLatest = useCallback(async () => {
    try {
      const page = await conciergeClient.history(friendship);
      setEntries(current => mergeHistory(current ?? [], page.entries));
      setEnded(page.ended);
      if (!paged.current) { paged.current = true; setBefore(page.next_before); }
      setError(null);
      setHistoryFailure(null);
    } catch (failure: unknown) {
      const message = failure instanceof Error ? failure.message : t("The conversation could not be loaded.");
      if (paged.current) setError(message);
      else setHistoryFailure(message);
    }
  }, [conciergeClient, friendship]);
  const retryHistory = () => { setHistoryFailure(null); void loadLatest(); };

  useEffect(() => {
    void loadLatest();
    let stop: (() => void) | undefined;
    let live = true;
    void conciergeClient.onHistoryChanged(changed => { if (changed === friendship) void loadLatest(); })
      .then(unlisten => { if (live) stop = unlisten; else unlisten(); });
    return () => { live = false; stop?.(); };
  }, [conciergeClient, friendship, loadLatest]);

  useEffect(() => {
    const element = scroller.current;
    if (element && stickToEnd.current) element.scrollTop = element.scrollHeight;
  }, [entries, outgoing]);
  useNeighborReadReceipt(scroller, entries, friendship, markRead);

  const loadEarlier = async () => {
    if (!before) return;
    stickToEnd.current = false;
    try {
      const page = await conciergeClient.history(friendship, before);
      setEntries(current => mergeHistory(current ?? [], page.entries));
      setBefore(page.next_before);
    } catch (failure: unknown) { setError(failure instanceof Error ? failure.message : t("Earlier messages could not be loaded.")); }
  };

  const byId = new Map((entries ?? []).map(entry => [entry.message_id, entry]));
  const bubbleKeys = useRef(new Map<string, string>());
  const { landed, pendingSends, shown } = conversationMessages(outgoing, entries ?? []);
  const bubbleKey = (messageId: string) => bubbleKeys.current.get(messageId)
    ?? [...landed].find(([, id]) => id === messageId)?.[0] ?? messageId;
  const pendingByKey = new Map(pendingSends.map(item => [item.key, item]));
  const work = conciergeWork(entries ?? [], { working: tabWorking, missing: enabled && concierge?.concierge_missing === true && !conciergeTab });
  const conciergeWorking = tabWorking && [...work.values()].some(entry => activeWork(entry.work));
  // The calm view of that standing: outcomes on their messages, the work under way once, "no reply needed" nowhere.
  const shownStanding = shownWork(work, (entries ?? []).map(entry => entry.message_id));
  const scrollTo = (messageId: string) => document.getElementById(`neighbor-msg-${messageId}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  // Your agents speak in your bubble; the caption names which one: the General Agent, or this friend's concierge.
  const agentLabel = (entry: HistoryEntry) => typeof entry.author === "object" && tabs[entry.author.agent]?.protected ? t("General", undefined, "agent") : t("Your concierge");
  const allowance = typeof friend.their_daily_limit === "number" ? { limit: friend.their_daily_limit, sent: friend.sent_today ?? 0 } : null;
  const limitReached = allowance !== null && allowance.sent >= allowance.limit;
  // Pausing is one way: your own pause leaves the composer open, theirs closes it.
  const paused = usePausedFriends(conciergeClient)(friendship, listedPaused(friend));
  const theyPaused = friend.their_paused === true;
  const canSend = enabled && !locked && !limitReached && !ended && !theyPaused;
  const sendCount = useRef(0);
  useEffect(() => {
    if (landed.size === 0) return;
    for (const [key, id] of landed) bubbleKeys.current.set(id, key);
    setOutgoing(current => current.filter(item => !landed.has(item.key)));
  });
  const settleSend = (key: string, change: Partial<OutgoingSend>) => setOutgoing(current => current.map(item => item.key === key ? { ...item, ...change } : item));
  const deliver = async (key: string, body: string, messageId: string) => {
    try {
      await runtimeClient.send(friendship, body, messageId);
      onSent();
    } catch (failure: unknown) {
      // Only a refusal the runtime named proves nothing went out; anything else may have, so it stays sending and is never sent again.
      if (failure instanceof NeighborRuntimeFailure && failure.reason !== "operation_id_conflict" && (failure.reason !== "unavailable" || failure.refusal)) {
        const refused = failure.refusal;
        const resetsAt = refused?.resets_at === undefined ? undefined : refused.resets_at < 1e12 ? refused.resets_at * 1000 : refused.resets_at;
        const line = refused ? refusalLine({ direction: "out", kind: "question", author: "me", body: "", at: Date.now(), message_id: "", reason: refused.reason,
          limit: refused.limit, resets_at: resetsAt, retry_after_seconds: refused.retry_after_seconds }, name, Date.now()) : null;
        settleSend(key, { state: "failed", reason: line ?? failure.message, ...(FINAL_REFUSALS.has(failure.reason) ? { final: true } : {}) });
      }
    }
    await loadLatest();
  };
  const send = async (body: string): Promise<boolean> => {
    if (!canSend) return false;
    // The encrypted envelope carries at most 32752 UTF-8 bytes of text; the draft stays for trimming.
    if (new TextEncoder().encode(body).length > MESSAGE_LIMIT_BYTES) {
      setError(t("This message is too long for {name}. Keep it under 32 KB.", { name }));
      return false;
    }
    const key = `outgoing-${++sendCount.current}`;
    const messageId = uid().replaceAll("-", "");
    setError(null); stickToEnd.current = true;
    setOutgoing(current => [...current, { key, messageId, body, at: Date.now(), state: "sending" }]);
    void deliver(key, body, messageId);
    return true;
  };
  const retrySend = (item: OutgoingSend) => {
    if (!canSend || item.state !== "failed" || item.final) return;
    const messageId = uid().replaceAll("-", "");
    settleSend(item.key, { messageId, state: "sending", reason: undefined, final: undefined });
    void deliver(item.key, item.body, messageId);
  };
  const sendFiles = async (body: string, paths: string[]): Promise<boolean> => {
    if (sending || !canSend) return false;
    setSending(true); setError(null); stickToEnd.current = true;
    try {
      await filesClient.send(friendship, body, paths);
      onSent();
      reloadFiles();
      await loadLatest();
      return true;
    } catch (failure: unknown) {
      setError(fileRefusal(failure, name));
      return false;
    } finally { setSending(false); }
  };

  const headerStatus = removed ? t("no longer connected") : !enabled ? t("Neighbors is off") : locked ? t("paused by plan")
    : concierge?.state === "concierge_starting" || concierge?.state === "paused" || conciergeNeedsAttention(concierge) ? conciergeStatusLine(concierge) : null;
  return <div className="neighbor-chat absolute inset-0 flex flex-col bg-[var(--ct-bg)] pt-[var(--ct-safe-top,0px)]">
    <div className={`${UI_PANEL.toolbar} ct-section-toolbar gap-3 px-4 py-0 text-[var(--ct-fg)] whitespace-nowrap`}>
      <button type="button" className="neighbor-chat__who ct-liquid-interactive" aria-label={t("Open {name}'s page", { name })} onClick={() => openNeighborPage(friendship)}>
        <span className="neighbor-chat__avatar"><AccountAvatar url={friend.photoURL} initial={accountInitials(name)} label="" size="node" /></span>
        <strong className="min-w-0 truncate">{name}</strong>
      </button>
      {headerStatus && <span className="neighbor-status"><span className="neighbor-dot" data-tone="muted" aria-hidden="true" />{headerStatus}</span>}
      {allowance && <span className="neighbor-note" title={tp("{name} allows you {count} message a day", "{name} allows you {count} messages a day", allowance.limit, { name })}>{t("{limit}/day, {sent} sent today", { limit: allowance.limit, sent: allowance.sent })}</span>}
      <span className="ml-auto" />
      <DropdownMenu menuLabel={t("{name} actions", { name })} items={[
        { label: t("Notifications"), submenu: { label: t("Notifications"), items: NOTIFY_CHOICES.map(choice => ({
          label: t(choice.label), selected: notify === choice.value, onClick: () => changeNotify(choice.value) })) } },
        { label: t("View permissions"), onClick: () => openNeighborPage(friendship, "permissions") },
        { label: t("Edit with General"), onClick: () => {
          void askGeneralAgent({ workspaces, tabs }, permissionInterviewTask({ name, friendshipId: friendship }))
            .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : t("The General Agent could not be reached.")));
        } },
        { label: t("Open in Neighborhood"), onClick: () => openNeighborPage(friendship) },
        ...friendReceiveItems(receiver, operation => receive.open(friendship, operation)),
      ]} trigger={<RowMenuButton label={t("Actions for {name}", { name })} title={t("{name} actions", { name })} />} />
    </div>
    {receiver && !receiver.receiving_here && <div role="status" className="neighbor-chat__moved">
      <span>{receiver.receiving_enabled ? t("{name}'s messages arrive on {machine}.", { name, machine: receiver.receiver_machine_label ?? t("another machine") })
        : (notReceivingReason(receiver)
          ? t("No machine is receiving {name}'s messages: {reason}.", { name, reason: notReceivingReason(receiver) ?? "" })
          : t("No machine is receiving {name}'s messages.", { name }))}</span>
      {receive.request === null && <Button size="sm" variant="ghost" onClick={() => receive.open(friendship, "set")}>Receive this friend here</Button>}
    </div>}
    {receive.request && receiver && <div className="neighbor-chat__notice"><FriendReceiveConfirm request={receive.request} receiver={receiver} friendName={name}
      targetMachine={machineLabel} client={runtimeClient} onClose={receive.close} /></div>}
    {enabled && concierge?.receiving_here && conciergeNeedsAttention(concierge) && <div className="neighbor-chat__notice"><ConciergeRecoveryNotice status={concierge} friendName={name}
      onSetUpWithGeneral={setUpWithGeneral} onOpenConcierge={tabId => focusTab(tabId, workspaceOfTab({ workspaces, tabs }, tabId))}
      onReviewAccess={() => openNeighborPage(friendship, "permissions")} /></div>}
    <div ref={scroller} className="neighbor-chat__scroll" onScroll={event => {
      const element = event.currentTarget;
      stickToEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    }}>
      <div className="neighbor-chat__column" role="log" aria-label={t("Conversation with {name}", { name })}>
        {before && <div className="neighbor-chat__earlier"><Button size="sm" onClick={() => { void loadEarlier(); }}>Show earlier messages</Button></div>}
        {entries === null && !historyFailure && <Loader label={t("Loading the conversation")} />}
        {entries === null && historyFailure && <InlineErrorNotice error={historyFailure} operation="loading your conversation with {name}" operationParams={{ name }}
          actions={[{ label: t("Retry"), onClick: retryHistory }]} />}
        {entries !== null && entries.length === 0 && pendingSends.length === 0 && !error && <div className="neighbor-chat__empty">
          <p className="neighbor-me__title">{removed ? t("No longer connected") : t("No messages yet")}</p>
          <p className="neighbor-me__hint">{removed ? t("You and {name} are no longer Neighbors.", { name }) : t("Say hi to {name}. Your concierge answers their agents within the permissions you set.", { name })}</p>
        </div>}
        {shown.map((entry, index) => {
          const day = dayLabel(entry.at, index > 0 ? shown[index - 1].at : null);
          const pending = pendingByKey.get(entry.message_id);
          const quoted = entry.in_reply_to ? byId.get(entry.in_reply_to) : undefined;
          const filesOf = (item: HistoryEntry) => files.filter(file => file.message_id === item.message_id);
          return <Fragment key={bubbleKey(entry.message_id)}>
            {day && <ChatDaySeparator label={day} />}
            <Entry entry={entry} friend={friend} friendName={name} agentLabel={agentLabel(entry)}
              files={filesOf(entry)}
              templateCards={filesOf(entry).filter(file => file.direction === "in" && file.state === "saved" && isTemplateFileName(file.name) && !dismissedCards.has(file.file_id))
                .map(file => <TemplateShareCardView key={file.file_id} friendship={friendship} fileId={file.file_id} senderName={name} onDismiss={() => dismissCard(file.file_id)} />)}
              onOpenFile={file => { void filesClient.open(friendship, file.file_id).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : t("The file could not be opened."))); }} grouped={!day && continuesGroup(entry, index > 0 ? shown[index - 1] : null)} interactive={friendInteractive && entry.direction === "in" && entry.author === "friend"}
              checking={checking === entry.message_id} onCheckDelivery={() => checkDelivery(entry.message_id)} quoted={quoted ? { label: speaker(quoted, name), excerpt: readableBody(quoted.body, new Set(filesOf(quoted).map(file => file.file_id))) } : null}
              onOpenQuoted={() => scrollTo(entry.in_reply_to!)}
              standing={shownStanding.has(entry.message_id) && <ConciergeWorkLine work={shownStanding.get(entry.message_id)!} tab={conciergeTab}
                canStop={enabled} stopping={stopping} onStop={stopConcierge} onOpenReply={scrollTo} />}
              settled={shownStanding.has(entry.message_id) && settledWork(shownStanding.get(entry.message_id)!.work)}
              quietOutcome={work.get(entry.message_id)?.work === "no_reply" ? CONCIERGE_WORK_LINE.no_reply : undefined}
              outgoing={pending && { state: pending.state, reason: pending.reason, onRetry: pending.final ? undefined : () => retrySend(pending) }}
              onFlag={entry.direction === "in" && !pending ? () => setFlagging(entry.message_id) : undefined} />
          </Fragment>;
        })}
      </div>
    </div>
    <div className="neighbor-chat__composer">
      {error && <InlineErrorNotice error={error} operation="messaging {name}" operationParams={{ name }} role="alert" />}
      {ended && <p role="status" className="neighbor-note neighbor-chat__limit">{t("This connection with {name} has ended. The conversation stays here for you to read.", { name })}</p>}
      {!ended && limitReached && enabled && !locked && <p role="status" className="neighbor-note neighbor-chat__limit">{tp("Limit reached: {name} allows {count} message a day. Ask them to raise it.", "Limit reached: {name} allows {count} messages a day. Ask them to raise it.", allowance!.limit, { name })}</p>}
      {!ended && paused && <div role="status" className="neighbor-note neighbor-chat__limit neighbor-chat__paused">
        <span>{pausedLine(name)}</span>
        <Button size="sm" onClick={() => setFriendPaused(conciergeClient, friendship, false, true, setError)}>Enable</Button>
      </div>}
      {!ended && theyPaused && <p role="status" className="neighbor-note neighbor-chat__limit">{theyPausedLine(name)}</p>}
      {!ended && conciergeWorking && <div role="status" className="neighbor-note neighbor-chat__limit neighbor-chat__working">
        <ConciergeIcon tab={conciergeTab} />
        <span>{t("Your concierge is working for {name}", { name })}</span>
        <ActivityDots size="small" tone="muted" />
        <Button size="compact" className="ml-auto" loading={stopping} aria-label="Stop your concierge" onClick={stopConcierge}>Stop</Button>
      </div>}
      <NeighborComposer name={name} disabled={!canSend} sending={sending} onError={setError}
        placeholder={ended ? t("This connection has ended") : !enabled ? t("Neighbors is off") : locked ? t("Messages are paused by your plan") : theyPaused ? t("{name} disabled messages from you", { name })
          : limitReached ? t("Daily limit reached") : t("Message {name}", { name })}
        onSend={send} onSendFiles={sendFiles} />
    </div>
    {flagging && <NeighborFlagDialog name={name} onClose={() => setFlagging(null)}
      onFlag={(category, reason) => flagMessage(friendship, flagging, category, reason).then(() => loadLatest())} />}
  </div>;
}

function Entry({ entry, friend, friendName, agentLabel, files, templateCards, onOpenFile, grouped, interactive, checking, onCheckDelivery, quoted, onOpenQuoted, standing, settled, outgoing, onFlag, quietOutcome }: {
  entry: HistoryEntry; friend: ConversationFriend; friendName: string; agentLabel: string; files: NeighborFile[]; templateCards?: ReactNode; onOpenFile: (file: NeighborFile) => void; grouped: boolean; interactive: boolean; checking: boolean; onCheckDelivery: () => void;
  quoted: { label: string; excerpt: string } | null; onOpenQuoted: () => void;
  /** Your concierge's standing on this message: inside the time row once settled, its own line while under way. */
  standing?: ReactNode; settled?: boolean;
  /** A send history has not shown yet: the shared delivery dot, or the refusal that proved it never went out. */
  outgoing?: { state: "sending" | "failed"; reason?: string; onRetry?: () => void };
  /** Messages from them can be flagged by you from their menu. */
  onFlag?: () => void;
  /** An outcome too quiet for a line of its own ("No reply needed"), kept in the time's tooltip. */
  quietOutcome?: string;
}) {
  const time = formatMessageTime(entry.at);
  const author = authorKind(entry);
  const mine = entry.direction === "out";
  const refusal = outgoing?.state === "failed" ? outgoing.reason ?? t("Not sent.") : mine ? refusalLine(entry, friendName, Date.now()) : null;
  const refused = entry.kind === "refusal" || entry.outcome === "refused" || refusal !== null;
  // Sending until the relay accepted it, then one tick, two once delivered, accent once read.
  const mark = receiptMark(entry);
  const flagged = !mine && entry.flags?.length ? flagLine(entry.flags) : null;
  const agentName = typeof entry.author === "object" ? agentLabel : t("{name}'s concierge", { name: friendName });
  const avatar = grouped ? <span className="neighbor-msg__avatar" aria-hidden="true" />
    : author === "me" || author === "my-agent" ? null
    : <span className="neighbor-msg__avatar" title={author === "friend-agent" ? agentName : friendName}>
      <AccountAvatar url={friend.photoURL} initial={accountInitials(friendName)} label="" size="node" />
      {author === "friend-agent" && <span className="neighbor-msg__badge"><Bot size={8} aria-hidden="true" /></span>}
    </span>;
  return <div id={`neighbor-msg-${entry.message_id}`} className="neighbor-msg" data-message-id={entry.message_id} data-side={mine ? "out" : "in"} data-author={author}
    data-kind={entry.kind} data-grouped={grouped || undefined} data-refused={refused || undefined}
    aria-label={author === "me" ? t("You") : author === "my-agent" ? agentName : author === "friend-agent" ? agentName : friendName}>
    {!mine && avatar}
    <div className="neighbor-msg__stack">
      {author === "my-agent" && !grouped && <p className="neighbor-msg__caption">{agentLabel}</p>}
      {entry.kind === "tab_request" && <p className="neighbor-note">asked to open a tab</p>}
      {/* The message's own menu sits beside its bubble, shown on hover, as in other messengers. */}
      <div className="neighbor-msg__bubble-row">
        <div className={mine ? "ct-user-bubble neighbor-msg__bubble" : "neighbor-msg__bubble"}>
          {quoted && <ReplyQuote label={quoted.label} excerpt={quoted.excerpt} onOpen={onOpenQuoted} />}
          <RichMarkdown text={readableBody(entry.body, new Set(files.map(file => file.file_id)))} localArtifacts={false} interactivePreviews={interactive} />
          {outgoing ? <ChatDeliveryState state={outgoing.state} onRetry={outgoing.onRetry} /> : mark === "sending" && <ChatDeliveryState state="sending" />}
        </div>
        {onFlag && <DropdownMenu className="neighbor-msg__menu" menuLabel={t("Message actions")} items={[{ label: t("Flag message…"), onClick: onFlag }]}
          trigger={<RowMenuButton label={t("Actions for this message from {name}", { name: friendName })} title="Message actions" />} />}
      </div>
      {files.length > 0 && <div className="neighbor-files" role="list" aria-label="Files">{files.map(file => <FileChip key={file.file_id} file={file} onOpen={onOpenFile} />)}</div>}
      {templateCards}
      <p className="neighbor-msg__meta">
        <time dateTime={new Date(entry.at).toISOString()} title={`${new Date(entry.at).toLocaleString(getLocale())}${quietOutcome ? `. ${quietOutcome}` : ""}`}>{time}</time>
        {mine && (refusal || mark === "not_delivered") ? <span className="neighbor-work neighbor-work--inline" data-work="refused">
          <span className="neighbor-work__text" title={refusal ?? undefined}>{refusal ?? t("Not delivered")}</span></span>
        : mark && mark !== "sending" && mark !== "not_delivered" && <ReceiptTicks mark={mark} at={mark === "read" ? entry.read_at! : mark === "delivered" ? entry.delivered_at ?? null : entry.at} />}
        {mine && entry.submission === "unconfirmed" && <span className="neighbor-note">submission unconfirmed</span>}
        {mine && !refusal && entry.delivery_status === "pending" && <Button size="compact" loading={checking} onClick={onCheckDelivery}>Check delivery</Button>}
        {settled && standing}
        {flagged && <span className="neighbor-work neighbor-work--inline" data-work="flagged">
          <Flag size={11} aria-hidden="true" /><span className="neighbor-work__text" title={flagged.detail}>{flagged.text}</span></span>}
      </p>
      {!settled && standing}
    </div>
  </div>;
}

const RECEIPT_LABEL: Record<Exclude<ReceiptMark, "sending" | "not_delivered">, string> = { sent: msg("Sent"), delivered: msg("Delivered"), read: msg("Read") };

/** One grey tick once sent, two once delivered, two in the accent once read; the tooltip says when. */
function ReceiptTicks({ mark, at }: { mark: Exclude<ReceiptMark, "sending" | "not_delivered">; at: number | null }) {
  const element = useRef<HTMLSpanElement>(null);
  useReadReceiptAnalytics(element, mark === "read");
  const label = t(RECEIPT_LABEL[mark]);
  const Icon = mark === "sent" ? Check : CheckCheck;
  return <span ref={element} role="img" className="neighbor-receipt" data-mark={mark} aria-label={label}
    title={at === null ? label : `${label} ${new Date(at).toLocaleString(getLocale())}`}>
    <Icon size={13} strokeWidth={2.25} aria-hidden="true" />
  </span>;
}

function ConciergeIcon({ tab }: { tab: Tab | undefined }) {
  return <span className="neighbor-work__icon" aria-hidden="true">
    {tab?.agent_type ? <AgentIcon providerId={tab.agent_type} className="text-[12px]" /> : <Bot size={12} />}</span>;
}

/** A settled outcome joins the message's time; work still under way keeps its own line with Stop. */
const settledWork = (work: ConciergeWorkEntry["work"]) => !activeWork(work) && work !== "waiting";

/** Where your concierge stands on a friend's message: settled, a quiet part of the time row; under way, one line under it that Stop interrupts. */
function ConciergeWorkLine({ work, tab, canStop, stopping, onStop, onOpenReply }: {
  work: ConciergeWorkEntry; tab: Tab | undefined; canStop: boolean; stopping: boolean; onStop: () => void; onOpenReply: (messageId: string) => void;
}) {
  const line = CONCIERGE_WORK_LINE[work.work];
  const active = activeWork(work.work);
  const settled = settledWork(work.work);
  // An answer or a refusal links to the reply that already says it all; without a reply, the reason is one truncated line.
  const reply = (work.work === "answered" || work.work === "refused") && work.reply;
  const reason = !reply && work.reason ? work.reason : null;
  const content = <>
    <ConciergeIcon tab={tab} />
    {reply
      ? <button type="button" className="neighbor-work__reply ct-liquid-interactive" onClick={() => onOpenReply(reply)}>{line}</button>
      : <span className="neighbor-work__text" title={reason ?? undefined}>{line}{reason ? `: ${reason}` : ""}</span>}
    {work.work === "working" && <ActivityDots size="small" tone="muted" />}
    {active && canStop && <Button size="compact" loading={stopping} aria-label="Stop your concierge" onClick={onStop}>Stop</Button>}
  </>;
  return settled
    ? <span className="neighbor-work neighbor-work--inline" data-work={work.work}>{content}</span>
    : <div className="neighbor-work" data-work={work.work} role="status">{content}</div>;
}

const FILE_STATE: Record<NeighborFile["state"], { label: string; tone: "ok" | "progress" | "muted" | "danger" }> = {
  saved: { label: msg("saved"), tone: "ok" },
  downloading: { label: msg("downloading"), tone: "progress" },
  expired: { label: msg("expired"), tone: "muted" },
  failed: { label: msg("failed"), tone: "danger" },
};

/** One attached file: its name, size and where the transfer stands; a saved file from them opens. */
function FileChip({ file, onOpen }: { file: NeighborFile; onOpen: (file: NeighborFile) => void }) {
  const state = FILE_STATE[file.state];
  const content = <>
    <Paperclip size={12} aria-hidden="true" />
    <span className="neighbor-file__name">{file.name}</span>
    <span className="neighbor-note">{formatBytes(file.size_bytes)}</span>
    <span className="neighbor-status"><span className="neighbor-dot" data-tone={state.tone} aria-hidden="true" />{t(state.label)}</span>
  </>;
  const openable = file.direction === "in" && file.state === "saved";
  // The list item wraps the button, so the chip stays a button that assistive tech and automation can press.
  return openable
    ? <span role="listitem" className="neighbor-file__item">
      <button type="button" className="neighbor-file ct-liquid-interactive" aria-label={t("Open {name}", { name: file.name })} onClick={() => onOpen(file)}>{content}</button>
    </span>
    : <span role="listitem" className="neighbor-file" data-state={file.state}>{content}</span>;
}

/** What a refused file send means, in the words the owner needs. */
function fileRefusal(failure: unknown, name: string): string {
  if (!(failure instanceof NeighborFilesFailure)) return failure instanceof Error ? failure.message : t("The files were not sent.");
  switch (failure.reason) {
    case "file_too_large": return t("Files can be up to {size} each.", { size: formatBytes(failure.limitBytes ?? 2 * 1024 * 1024) });
    case "file_daily_limit": return t("{name} accepts no more files today.", { name });
    case "sender_quota": return t("You have sent all the files you can today.");
    case "files_disabled": return t("{name} does not accept files.", { name });
    case "file_rate_limited": return t("Too many files right now. Try again shortly.");
    case "recipient_paused": return t("Not sent: {name} disabled messages from you.", { name });
    default: return failure.message;
  }
}
