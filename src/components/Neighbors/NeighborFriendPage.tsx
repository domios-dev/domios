import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Bell, Bot, FolderOpen, MessagesSquare, Pause, ShieldCheck, Sparkles, UserX, X } from "lucide-react";
import { plansAction } from "../billing/purchaseSwitch";
import { AccountAvatar } from "../Titlebar/AccountAvatar";
import { accountInitials } from "../Settings/accountModel";
import { SettingsPage, SettingsPill } from "../Settings/shared";
import { Button } from "../shared/Button";
import { DropdownSelect } from "../shared/DropdownMenu";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useBackDismissal } from "../../lib/backDismissal";
import { trapDialogTab, useDialogFocus } from "../shared/dialogFocusTrap";
import { useAgentProviders } from "../../hooks/useAgentProviders";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { ChangeConciergeDialog } from "./ChangeConciergeDialog";
import { focusTab, workspaceOfTab } from "./neighborAgent";
import type { HistoryPage, NeighborConciergeClient, NeighborNotify } from "./neighborConciergeClient";
import { Chip } from "../shared/Chip";
import { openNeighbor, type NeighborSection } from "./neighborFocus";
import { listedPaused, neighborName, type Neighbor } from "./neighborModel";
import { ConciergeRecoveryNotice } from "./NeighborPanel";
import { NeighborPermissionsEditor } from "./NeighborPermissionsEditor";
import { formatBytes, neighborFilesClient, type NeighborFileQuota, type NeighborFilesClient } from "./neighborFilesClient";
import { formatAge, formatUntil } from "../../lib/timeLabels";
import type { NeighborPermissionDraft, NeighborRuntimeClient } from "./neighborRuntimeClient";
import { conciergeNeedsAttention, conciergeStatusLine, useConciergeStatus, type ConciergeStatus } from "./useConciergeStatus";
import { useNeighborPermission } from "./useNeighborPermission";
import { NOTIFY_CHOICES, useNeighborNotify } from "./neighborNotify";
import { pausedLine, setFriendPaused, theyPausedLine, usePausedFriends } from "./neighborPause";
import { LiquidToggle } from "../shared/LiquidToggle";
import { receivingLine, useReceiverState } from "./useReceiverState";
import { useNeighborStatus } from "./neighborStatusStore";
import { NeighborReceiveHere } from "./NeighborReceiveHere";
import { grantSummary, useReceiverGrants } from "./neighborReceiverGrants";
import { agentModelForBadge } from "../../lib/agentLabel";
import { findCatalogueModel } from "../../lib/agentModelName";
import { getLocale, t } from "../../i18n";

function conciergeState(status: ConciergeStatus | null, bound: boolean): { label: string; tone: "green" | "amber" | "muted" | "accent" } {
  if (conciergeNeedsAttention(status)) return { label: conciergeStatusLine(status), tone: "amber" };
  if (status?.state === "concierge_missing" || (!status && !bound)) return { label: t("missing"), tone: "amber" };
  if (status?.state === "concierge_starting") return { label: t("starting"), tone: "accent" };
  if (status?.state === "receiving_elsewhere") return { label: t("idle"), tone: "muted" };
  if (status?.state === "not_receiving") return { label: t("not receiving"), tone: "muted" };
  if (status?.state === "paused") return { label: t("disabled"), tone: "muted" };
  return status?.state === "ready" ? { label: t("ready"), tone: "green" } : { label: t("checking concierge"), tone: "muted" };
}

/** One Neighbor's settings: the conversation, their concierge, what they may ask, notifications, and removal. */
export function NeighborFriendPage({ friend, locked, enabled, pending, section, origin, runtimeClient, conciergeClient, filesClient = neighborFilesClient,
  onBack, onTalkAbout, onInterview, onLimit, onRemove, onPlans }: {
  friend: Neighbor; locked: boolean; enabled: boolean; pending: boolean;
  /** The section the window opens scrolled to, when an entry point asked for one. */
  section: NeighborSection | null;
  /** Viewport centre of the node that opened this window, so it can grow from and fold back into it. */
  origin?: { x: number; y: number } | null;
  runtimeClient: NeighborRuntimeClient; conciergeClient: NeighborConciergeClient; filesClient?: NeighborFilesClient;
  onBack: () => void; onTalkAbout: () => void; onInterview: () => void;
  onLimit: (limit: number) => Promise<boolean>; onRemove: () => Promise<boolean>; onPlans: () => void;
}) {
  const name = neighborName(friend);
  const friendship = friend.friendship_id;
  const { permission } = useNeighborPermission(runtimeClient, conciergeClient, friendship);
  const receiver = useReceiverState(runtimeClient, enabled, friendship, friend.my_receiver);
  const runtimeStatus = useNeighborStatus(runtimeClient, enabled);
  const receiverGrants = useReceiverGrants(runtimeClient, friendship, receiver?.revision ?? -1, enabled && receiver !== null);
  const grantPreview = receiverGrants?.preview;
  const effectiveGrant = receiver?.receiving_here ? permission
    : grantPreview && receiver && grantPreview.revision === receiver.revision ? grantPreview.previous : null;
  const concierge = useConciergeStatus(runtimeClient, enabled)[friendship] ?? null;
  const workspaces = useMuxSelector(state => state.workspaces);
  const tabs = useMuxSelector(state => state.tabs);
  const { providers } = useAgentProviders();
  const [changing, setChanging] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notify, changeNotify] = useNeighborNotify(conciergeClient, friendship, friend.notify, setError);
  const paused = usePausedFriends(conciergeClient)(friendship, listedPaused(friend));
  const [quota, setQuota] = useState<NeighborFileQuota | null>(null);
  // The newest page of the conversation dates the last message and counts today's from them, as a floor when older pages remain.
  const [recent, setRecent] = useState<HistoryPage | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    conciergeClient.history(friendship, undefined, controller.signal).then(setRecent, () => setRecent(null));
    return () => controller.abort();
  }, [conciergeClient, friendship]);
  useEffect(() => {
    const controller = new AbortController();
    filesClient.usage(friendship, controller.signal).then(setQuota, () => setQuota(null));
    return () => controller.abort();
  }, [filesClient, friendship]);
  const permissions = useRef<HTMLDivElement>(null);
  const gatewayId = concierge?.gateway_tab ?? friend.gateway_tab ?? null;
  const gateway = gatewayId ? tabs[gatewayId] : undefined;
  const state = conciergeState(concierge, Boolean(gateway));
  const needsRecovery = enabled && concierge?.receiving_here && conciergeNeedsAttention(concierge);
  const provider = gateway?.agent_type ? providers.find(entry => entry.id === gateway.agent_type) : undefined;
  const model = gateway ? agentModelForBadge({ sessionModel: gateway.agent_session_model,
    providerResolvedModel: gateway.agent_provider_resolved_model, requestedModel: gateway.agent_requested_model }) : null;
  const modelName = findCatalogueModel(provider?.available_models, model)?.display_name ?? model;

  const conciergeCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = section === "permissions" ? permissions.current : section === "concierge" ? conciergeCard.current : null;
    target?.scrollIntoView({ block: "start" });
  }, [section]);

  const fail = (failure: unknown, fallback: string) => setError(failure instanceof Error ? failure.message : fallback);

  // The window grows out of the node that was clicked and folds back into it on close.
  const titleId = useId();
  const layer = useRef<HTMLDivElement>(null);
  // Focus starts inside the window and returns to this friend's node, wherever the window was opened from.
  const windowRef = useDialogFocus<HTMLElement>(() => document.querySelector<HTMLElement>(`[data-node-id="${friendship}"]`));
  const [closing, setClosing] = useState(false);
  const [fromStyle, setFromStyle] = useState<CSSProperties | undefined>(undefined);
  useLayoutEffect(() => {
    const box = layer.current?.getBoundingClientRect();
    if (box && origin) {
      setFromStyle({ "--neighbor-from-dx": `${origin.x - box.left - box.width / 2}px`, "--neighbor-from-dy": `${origin.y - box.top - box.height / 2}px` } as CSSProperties);
    }
  }, [origin]);
  const close = () => {
    if (closing) return;
    // Without a running animation (reduced motion, or no styles at all) there is no animation end to wait for.
    const reduced = typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animated = windowRef.current !== null && getComputedStyle(windowRef.current).animationName !== "none" && getComputedStyle(windowRef.current).animationName !== "";
    const still = reduced || !animated;
    if (still) onBack();
    else setClosing(true);
  };
  useBackDismissal(true, close);
  const status = !enabled ? t("Neighbors is off") : locked ? t("paused by plan") : conciergeStatusLine(concierge);
  const receiverMachine = receiver ? (receiver.receiver_machine_label ?? (receiver.receiving_here ? runtimeStatus?.machine_label ?? t("this machine") : t("receiver"))) : "";
  const notifyOptions = NOTIFY_CHOICES.map(choice => ({ ...choice, label: t(choice.label) }));

  return <div ref={layer} className="neighbor-window-layer" data-closing={closing || undefined}
    onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <section ref={windowRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="neighbor-window" style={fromStyle} data-paused={paused || undefined}
      onKeyDown={event => {
        // The concierge dialog above owns the keyboard while it is open.
        if (changing) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
        trapDialogTab(event, windowRef.current);
      }}
      onAnimationEnd={event => { if (closing && event.target === event.currentTarget) onBack(); }}>
      <header className="neighbor-window__hero">
        <span className="neighbor-window__avatar"><AccountAvatar url={friend.photoURL} initial={accountInitials(name)} label="" size="node" />
          {paused && <span className="neighbor-pause-glyph" aria-hidden="true"><Pause size={12} /></span>}</span>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="neighbor-friend__name">{name}</h2>
          {friend.email && <p className="neighbor-note">{friend.email}</p>}
          {!needsRecovery && <p className="neighbor-status"><span className="neighbor-dot" data-tone={enabled && !locked ? "ok" : "muted"} aria-hidden="true" />
            <span>{status}<span className="neighbor-note">{t(", since {date}", { date: new Date(friend.since * 1000).toLocaleDateString(getLocale()) })}</span></span></p>}
          {receiver && <p className="neighbor-note">{t("{receiving} · Effective access on {machine}: {access}", { receiving: receivingLine(receiver), machine: receiverMachine, access: effectiveGrant ? grantSummary(effectiveGrant) : t("unavailable") })}</p>}
          {paused && <p className="neighbor-note">{pausedLine(name)}</p>}
          {friend.their_paused && <p className="neighbor-note">{theyPausedLine(name)}</p>}
          <FriendStats friend={friend} quota={quota} page={recent} />
        </div>
        <div className="neighbor-window__actions">
          {locked ? <Button size="sm" variant="accent" onClick={onPlans}>{plansAction(t("View plans"))}</Button>
            : <Button size="sm" variant="primary" onClick={() => openNeighbor(friendship)}><MessagesSquare size={14} aria-hidden="true" /><span>Open conversation</span></Button>}
          <Button size="sm" onClick={onTalkAbout}><Sparkles size={14} aria-hidden="true" /><span>{t("Talk about {name}", { name })}</span></Button>
          {/* On means they can write to you and the concierge works; off is the runtime's pause. */}
          <label className="neighbor-window__pause" data-paused={paused || undefined}>
            <LiquidToggle aria-label={t("Enabled for {name}", { name })} checked={!paused} disabled={pending}
              onCheckedChange={next => setFriendPaused(conciergeClient, friendship, !next, paused, setError)} />
            <span aria-hidden="true">Enabled</span>
          </label>
          <button type="button" className="neighbor-window__close ct-liquid-interactive" aria-label={t("Close {name}", { name })} onClick={close}><X size={15} aria-hidden="true" /></button>
        </div>
      </header>
      <div className="neighbor-window__body">
      <SettingsPage title={name}>
        {error && <InlineErrorNotice error={error} operation="managing {name}" operationParams={{ name }} role="alert" />}
        {needsRecovery && concierge && <ConciergeRecoveryNotice status={concierge} friendName={name} onSetUpWithGeneral={onInterview}
          onOpenConcierge={tabId => focusTab(tabId, workspaceOfTab({ workspaces, tabs }, tabId))}
          onReviewAccess={() => permissions.current?.scrollIntoView({ block: "start", behavior: "smooth" })} />}

        <div ref={conciergeCard}>
        <FriendSection icon={<Bot size={16} />} title={t("Concierge")} description={t("The agent that answers {name} within the permissions below.", { name })}
          headerRight={!needsRecovery && concierge?.state !== "ready" && <SettingsPill tone={state.tone}>{state.label}</SettingsPill>}>
          {concierge?.concierge_dormant && <p className="neighbor-note">Starts fresh when you receive this friend's messages here.</p>}
          {enabled && !locked && receiver && !receiver.receiving_here && <NeighborReceiveHere key={`${friendship}:set`}
            friendship={friendship} client={runtimeClient} receiver={receiver} friendName={name} targetMachine={runtimeStatus?.machine_label}
            onReceive={(revision, decision) => runtimeClient.receiveFriend(friendship, revision, "set", decision)} />}
          <div className="neighbor-friend__row pl-[calc(2rem+var(--neighbor-space-2))]">
            <span className="min-w-0">
              <span className="neighbor-friend__label">{gateway ? `${provider?.display_name ?? gateway.agent_type ?? t("Agent")}${modelName ? ` · ${modelName}` : ""}` : t("No concierge on this machine")}</span>
            </span>
            {!needsRecovery && <span className="neighbor-confirm__actions">
              {gateway && gatewayId && <Button size="sm" onClick={() => focusTab(gatewayId, workspaceOfTab({ workspaces, tabs }, gatewayId))}>Open its chat</Button>}
              <Button size="sm" variant={gateway ? "ghost" : "accent"} onClick={() => setChanging(true)}>{gateway ? t("Change agent") : t("Set up concierge")}</Button>
            </span>}
          </div>
          {enabled && !locked && receiver?.receiving_here && <NeighborReceiveHere key={`${friendship}:reset`}
            friendship={friendship} client={runtimeClient} receiver={receiver} friendName={name} operation="reset" targetMachine={runtimeStatus?.machine_label}
            onReceive={revision => runtimeClient.receiveFriend(friendship, revision, "reset")} />}
        </FriendSection>
        </div>

        <div ref={permissions}>
          <FriendSection icon={<ShieldCheck size={16} />} title={t("Permissions")} description={t("Permissions stored on {machine} for {name}, and how often they may ask.", { machine: runtimeStatus?.machine_label ?? t("this machine"), name })}>
            <NeighborPermissionsEditor neighbor={friend} name={name} permission={permission} pending={pending}
              onSave={(permission: NeighborPermissionDraft) => conciergeClient.setPermission(friendship, permission)}
              onSaveDailyLimit={dailyLimit => conciergeClient.setDailyLimit(friendship, dailyLimit)}
              onSaveFileDailyLimit={bytes => filesClient.setDailyLimit(friendship, bytes)}
              onLimit={onLimit} onEditWithGeneral={onInterview} />
          </FriendSection>
        </div>

        <FriendSection icon={<FolderOpen size={16} />} title={t("Files")} description={t("New files from {name} save on their receiving machine. Files already saved here stay in this friend's folder.", { name })}
          headerRight={<Button size="sm" onClick={() => { void filesClient.openFolder(friendship).catch((failure: unknown) => fail(failure, t("Their folder could not be opened."))); }}>Open folder</Button>}>
          {quota && <p className="neighbor-note">{t("Today you sent {used} of the {limit} {name} accepts, resets {until}.", { used: formatBytes(quota.friend.used_bytes), limit: formatBytes(quota.friend.limit_bytes), name, until: formatUntil(quota.friend.resets_at, Date.now()) })}</p>}
        </FriendSection>

        <FriendSection icon={<Bell size={16} />} title={t("Notifications")} description={t("Where {name}'s messages reach you. Previews show only a first line.", { name })}
          headerRight={<DropdownSelect aria-label="Notifications" value={notify} options={notifyOptions}
            onChange={value => changeNotify(value as NeighborNotify)} />} />

        <FriendSection icon={<UserX size={16} />} title={t("Remove friend")} className="neighbor-friend__danger"
          description={t("{name}'s agents lose access to yours, and you would need a new request to reconnect.", { name })}
          headerRight={!confirmRemove && <Button size="sm" variant="danger" disabled={pending} onClick={() => setConfirmRemove(true)}>Remove friend</Button>}>
          {confirmRemove && <div role="group" aria-label="Confirm removal" className="neighbor-confirm">
            <p>{t("Remove {name}? Their concierge stops answering them.", { name })}</p>
            <div className="neighbor-confirm__actions">
              <Button size="sm" variant="danger" disabled={pending} onClick={() => { void onRemove().then(removed => { if (removed) onBack(); }); }}>Confirm remove</Button>
              <Button size="sm" disabled={pending} onClick={() => setConfirmRemove(false)}>{t("Keep {name}", { name })}</Button>
            </div>
          </div>}
        </FriendSection>
      </SettingsPage>
      </div>
    </section>
    {changing && <ChangeConciergeDialog friendship={friendship} name={name} currentProvider={gateway?.agent_type ?? null}
      machineAccess={permission?.machine_access ?? null} client={conciergeClient}
      receiveControl={enabled && !locked && receiver && !receiver.receiving_here && <NeighborReceiveHere
        friendship={friendship} client={runtimeClient} receiver={receiver} friendName={name} targetMachine={runtimeStatus?.machine_label}
        onReceive={(revision, decision) => runtimeClient.receiveFriend(friendship, revision, "set", decision)} />}
      onClose={() => setChanging(false)} />}
  </div>;
}

/** One section of the friend's window: a heading with its icon, description and action, then its content.
 *  The window is the only surface; sections are separated by space and a hairline, never nested cards. */
function FriendSection({ icon, title, description, headerRight, className, children }: {
  icon: ReactNode; title: string; description: ReactNode; headerRight?: ReactNode; className?: string; children?: ReactNode;
}) {
  const titleId = useId();
  return <section role="group" aria-labelledby={titleId} className={`neighbor-section ${className ?? ""}`}>
    <header className="neighbor-section__head">
      <span className="neighbor-section__icon" aria-hidden="true">{icon}</span>
      <div className="neighbor-section__heading">
        <h3 id={titleId} className="neighbor-section__title">{title}</h3>
        <p className="neighbor-section__desc">{description}</p>
      </div>
      {headerRight && <div className="neighbor-section__aside">{headerRight}</div>}
    </header>
    {children && <div className="neighbor-section__body">{children}</div>}
  </section>;
}

/** One quiet line of today's numbers; a value we do not know yet is left out rather than guessed. */
function FriendStats({ friend, quota, page }: { friend: Neighbor; quota: NeighborFileQuota | null; page: HistoryPage | null }) {
  const now = Date.now();
  const today = new Date(now).toDateString();
  const history = page?.entries;
  const received = history?.filter(entry => entry.direction === "in" && new Date(entry.at).toDateString() === today).length;
  // Older pages can still hold today's messages only when this page reaches back no further than today.
  const partial = Boolean(page?.next_before) && history !== undefined && history.length > 0
    && new Date(Math.min(...history.map(entry => entry.at))).toDateString() === today;
  const last = history && history.length > 0 ? Math.max(...history.map(entry => entry.at)) : null;
  const chips = [
    typeof friend.sent_today === "number" ? (typeof friend.their_daily_limit === "number"
      ? t("{sent} of {limit} sent today", { sent: friend.sent_today, limit: friend.their_daily_limit }) : t("{sent} sent today", { sent: friend.sent_today })) : null,
    received !== undefined ? t("{count} received today", { count: `${received}${partial ? "+" : ""}` }) : null,
    quota ? t("{used} of {limit} files today", { used: formatBytes(quota.friend.used_bytes), limit: formatBytes(quota.friend.limit_bytes) }) : null,
    last !== null ? t("last message {age}", { age: formatAge(last, now) }) : null,
  ].filter((chip): chip is string => chip !== null);
  if (chips.length === 0) return null;
  return <p className="neighbor-friend__stats" aria-label="Today with this friend">{chips.map(chip => <Chip key={chip} variant="muted">{chip}</Chip>)}</p>;
}
