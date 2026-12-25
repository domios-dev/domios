import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Mail, Pause, Plus, RefreshCw, UserRound } from "lucide-react";
import { plansAction } from "../billing/purchaseSwitch";
import { formatAge } from "../../lib/timeLabels";
import { useAccount } from "../Settings/useAccount";
import { accountTrayModel } from "../Titlebar/accountTrayModel";
import { AccountAvatar } from "../Titlebar/AccountAvatar";
import { accountInitials } from "../Settings/accountModel";
import { BusySpinner, BusyState } from "../shared/BusyState";
import { Button } from "../shared/Button";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { UI_PANEL, UI_TEXT } from "../shared/design";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { AddNeighborDialog } from "./AddNeighborDialog";
import { NeighborPrivacyNote, NeighborRequestPanel } from "./NeighborPanel";
import { NeighborFriendPage } from "./NeighborFriendPage";
import { askGeneralAgent, permissionInterviewTask, talkAboutTask, type NeighborSubject } from "./neighborAgent";
import type { NeighborClient } from "./neighborClient";
import { onNeighborFocus, takeNeighborFocus, type NeighborFocus, type NeighborSection } from "./neighborFocus";
import { neighborhoodNodes, STATUS_LABEL, type NeighborhoodNode } from "./neighborhoodModel";
import { listedPaused, neighborName } from "./neighborModel";
import { usePausedFriends } from "./neighborPause";
import { neighborRuntimeClient, type NeighborRuntimeClient } from "./neighborRuntimeClient";
import { neighborConciergeClient, type NeighborConciergeClient } from "./neighborConciergeClient";
import type { NeighborFilesClient } from "./neighborFilesClient";
import { referralStatus } from "./referralTrial";
import { useNeighbors } from "./useNeighbors";
import { useNeighborsSwitch } from "./neighborsSwitch";
import { readNeighborCache, writeNeighborCache, type CachedNeighbors } from "./neighborListCache";
import { ActivityDots } from "../shared/ActivityDots";
import { getLocale, t, tp } from "../../i18n";

const openPlans = () => window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "settings:plans" } }));

const NEVER_CHANGE = () => true;

function useTabMapReader() {
  const store = useContext(MuxStateStoreContext);
  const fallbackRef = useRef<{ workspaces: ExtendedState["workspaces"]; tabs: ExtendedState["tabs"] }>({ workspaces: [], tabs: {} });
  useMuxSelector(
    (state) => {
      if (!store) fallbackRef.current = { workspaces: state.workspaces, tabs: state.tabs };
      return null;
    },
    NEVER_CHANGE,
  );
  return () => {
    if (store) {
      const state = store.getState();
      return { workspaces: state.workspaces, tabs: state.tabs };
    }
    return fallbackRef.current;
  };
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
  if (!step) return;
  const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-neighbor-node]:not(:disabled)"));
  const index = nodes.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0 || nodes.length === 0) return;
  event.preventDefault();
  nodes[(index + step + nodes.length) % nodes.length].focus();
}

export function NeighborsView({ config, client, runtimeClient = neighborRuntimeClient, conciergeClient = neighborConciergeClient, filesClient, visible = true }: {
  config?: object | null; client?: NeighborClient; runtimeClient?: NeighborRuntimeClient; conciergeClient?: NeighborConciergeClient; filesClient?: NeighborFilesClient; visible?: boolean;
}) {
  const neighborsSwitch = useNeighborsSwitch(config);
  const account = useAccount();
  const identity = account.model.kind === "signed_in" ? account.model.identity.uid : null;
  // The page remounts once the account resolves, so a friend another surface asked for is held here, above that key.
  const [focus, setFocus] = useState<NeighborFocus | null>(null);
  useEffect(() => {
    const take = () => { const next = takeNeighborFocus(); if (next) setFocus(next); };
    take();
    return onNeighborFocus(take);
  }, []);
  return <NeighborhoodPage key={identity} identity={identity} account={account} client={client} runtimeClient={runtimeClient} conciergeClient={conciergeClient} filesClient={filesClient}
    focus={focus} enabled={neighborsSwitch.enabled} visible={visible} onEnable={() => { void neighborsSwitch.setEnabled(true); }} />;
}

function NeighborhoodPage({ identity, account, client, runtimeClient, conciergeClient, filesClient, focus, enabled, visible, onEnable }: {
  identity: string | null; account: ReturnType<typeof useAccount>; client?: NeighborClient; runtimeClient: NeighborRuntimeClient;
  conciergeClient: NeighborConciergeClient; filesClient?: NeighborFilesClient;
  focus: NeighborFocus | null; enabled: boolean; visible: boolean; onEnable: () => void;
}) {
  const neighbors = useNeighbors(identity, client, visible);
  const readTabMap = useTabMapReader();
  const me = accountTrayModel(account.model, null);
  const isPaused = usePausedFriends(conciergeClient, visible);
  const pausedInList = (id: string) => { const friend = graph?.friends.find(entry => entry.friendship_id === id); return friend ? listedPaused(friend) : undefined; };
  const [selected, setSelected] = useState<string | null>(null);
  const [openSection, setOpenSection] = useState<NeighborSection | null>(null);
  // Where the friend's window grows from: the node that was clicked, or the friend's node when another surface opened it.
  const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);
  const nodeCentre = (id: string) => {
    // Friendship and request ids are hex, so they sit in the selector as they are.
    const box = document.querySelector(`[data-node-id="${id}"] .neighbor-node__disc`)?.getBoundingClientRect();
    return box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
  };
  const [adding, setAdding] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const awaitingAccept = useRef<string | null>(null);
  useEffect(() => {
    if (!focus) return;
    setOrigin(nodeCentre(focus.id)); setSelected(focus.id); setOpenSection(focus.section);
  }, [focus]);
  const list = neighbors.list;
  // The last known graph draws at once; only a first load with nothing remembered shows a loading state.
  const cached = useMemo(() => readNeighborCache(identity), [identity]);
  const updating = identity !== null && list === null && cached !== null && !neighbors.error;
  const graph: CachedNeighbors | null = list ?? (updating ? cached : null);
  useEffect(() => { if (identity && list) writeNeighborCache(identity, list); }, [identity, list]);
  const paid = list?.access === "paid";
  const nodes = identity && enabled ? neighborhoodNodes(graph, graph !== null) : [];
  const friend = list?.friends.find(entry => entry.friendship_id === selected);
  const request = list?.incoming.find(entry => entry.request_id === selected);
  const referral = neighbors.referral && list ? referralStatus(neighbors.referral, list.access, seconds => new Date(seconds * 1000).toLocaleString(getLocale())) : null;

  const ask = (text: string) => {
    setAgentError(null);
    void askGeneralAgent(readTabMap(), text).catch((failure: unknown) => setAgentError(failure instanceof Error ? failure.message : t("The General Agent could not be reached.")));
  };
  const interview = (subject: NeighborSubject) => ask(permissionInterviewTask(subject));

  // An accepted request becomes a connection on the next list; that is when its id exists for the interview.
  useEffect(() => {
    const uid = awaitingAccept.current;
    const accepted = uid ? list?.friends.find(entry => entry.uid === uid) : undefined;
    if (!accepted) return;
    awaitingAccept.current = null;
    setSelected(accepted.friendship_id);
    interview({ name: neighborName(accepted), friendshipId: accepted.friendship_id });
  }, [list]);

  const people = (graph?.friends.length ?? 0);
  const requests = (graph?.incoming.length ?? 0);
  const invited = (graph?.outgoing.length ?? 0);
  const summary = [tp("{count} neighbor", "{count} neighbors", people),
    ...(requests ? [tp("{count} request", "{count} requests", requests)] : []), ...(invited ? [tp("{count} invited", "{count} invited", invited)] : [])].join(", ");
  const panelOpen = enabled && Boolean(request);

  return <div className="neighbors-view absolute inset-0 flex flex-col bg-[var(--ct-bg)] pt-[var(--ct-safe-top,0px)]">
    <div className={`${UI_PANEL.toolbar} ct-section-toolbar justify-start gap-3 px-4 py-0 text-[var(--ct-fg)] whitespace-nowrap`}>
      <strong>Neighborhood</strong>
      <span className={`${UI_TEXT.meta} opacity-70`}>
        {identity && graph ? summary : null}
      </span>
      {updating && <span role="status" className="neighbors-updating"><ActivityDots size="small" tone="muted" active /><span>Updating</span></span>}
      {identity && <button type="button" className="neighbors-refresh ct-liquid-interactive ml-auto" aria-label="Refresh Neighbors" title="Refresh Neighbors"
        disabled={neighbors.pending || neighbors.refreshing} onClick={neighbors.refresh}>
        <BusySpinner icon={RefreshCw} size={13} spinning={neighbors.pending || neighbors.refreshing} />
      </button>}
    </div>
    <div className="neighbors-body" data-panel={panelOpen || undefined}>
      <div className="neighbors-canvas ct-canvas-background">
        {((enabled && neighbors.error) || agentError) && <div className="neighbors-notices">
          {enabled && neighbors.error && <InlineErrorNotice error={neighbors.error} operation={t("managing your Neighbors")} role="alert" />}
          {agentError && <InlineErrorNotice error={agentError} operation={t("asking your General Agent")} role="alert" />}
        </div>}
        <div className="neighbors-stage" role="group" aria-label="Your neighborhood" onKeyDown={moveFocus}>
          <svg className="neighbors-edges" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {nodes.map(node => <line key={node.id} className="neighbor-edge" data-kind={node.kind} data-active={node.id === selected || undefined}
              x1={50} y1={50} x2={node.x} y2={node.y} vectorEffect="non-scaling-stroke" />)}
          </svg>
          <div className="neighbor-me" data-signed-in={identity ? true : undefined} data-off={identity && !enabled ? true : undefined}>
            <span className="neighbor-me__ring">
              {me.kind === "signed_in" ? <AccountAvatar url={me.avatarUrl} initial={me.initial} label="" size="node" />
                : <span className="neighbor-me__ghost"><UserRound size={26} aria-hidden="true" /></span>}
            </span>
            {me.kind === "signed_in" && !enabled ? <div className="neighbor-me__signin" role="status">
                <p className="neighbor-me__title">Neighbors is off</p>
                <p className="neighbor-me__hint">Your connections and permissions are kept.</p>
                <Button size="sm" variant="primary" onClick={onEnable}>Turn on Neighbors</Button>
              </div>
              : me.kind === "signed_in" ? <span className="neighbor-node__name">You</span>
              : <div className="neighbor-me__signin">
                <p className="neighbor-me__title">Sign in to meet your neighbors</p>
                <p className="neighbor-me__hint">Connect with people you trust so your agents can ask theirs for help. You decide what they can share.</p>
                <Button size="sm" variant="primary" disabled={account.model.kind === "pending"} loading={account.signingIn}
                  onClick={() => { void account.signIn(); }}>{account.signingIn ? t("Signing in…") : t("Sign in")}</Button>
                {account.cancelSignIn && <Button size="sm" onClick={() => void account.cancelSignIn?.()}>Cancel</Button>}
              </div>}
          </div>
          {nodes.map((node, index) => <NodeButton key={node.id} node={node} index={index} selected={node.id === selected}
            paused={node.kind === "neighbor" && isPaused(node.id, pausedInList(node.id))}
            canInvite={graph?.can_invite} onSelect={() => {
              if (node.kind === "invited") return;
              if (node.kind === "add") {
                if (list?.can_invite) setAdding(true);
                else if (list?.can_invite === false) openPlans();
                return;
              }
              setOpenSection(null);
              setOrigin(nodeCentre(node.id));
              setSelected(current => current === node.id ? null : node.id);
            }} />)}
          {identity && list === null && !updating && !neighbors.error && <div className="neighbors-loading"><BusyState inline label={t("Loading Neighbors")} phase="work" /></div>}
        </div>
        {identity && enabled && list && people + requests + invited === 0 && <p className="neighbors-caption">Add someone you trust. Your agents can then ask theirs for help, and you decide what they may share.</p>}
        {/* The one control that moves every friend: it says so, with how many and onto which machine. */}

        {referral && <div role="status" className="ct-card ct-card--static neighbors-referral">
          <p className="ct-card__meta">{referral}</p>
          {neighbors.referral?.trial_end !== null && neighbors.referral?.trial_end !== undefined && <Button size="sm" variant="accent" onClick={openPlans}>{plansAction(t("Subscribe"))}</Button>}
        </div>}
      </div>
      {enabled && request && <NeighborRequestPanel request={{ ...request, name: neighborName(request) }} pending={neighbors.pending}
        onAccept={() => {
          awaitingAccept.current = request.uid;
          void neighbors.apply({ operation: "respond", request_id: request.request_id, accept: true }).then(ok => {
            if (ok) setSelected(null);
            else awaitingAccept.current = null;
          });
        }}
        onDecline={() => { void neighbors.apply({ operation: "respond", request_id: request.request_id, accept: false }).then(ok => { if (ok) setSelected(null); }); }}
        onClose={() => setSelected(null)} />}
    </div>
    <NeighborPrivacyNote className="neighbors-privacy" />
    {enabled && friend && identity && <NeighborFriendPage key={friend.friendship_id} friend={friend} locked={!paid} enabled={enabled}
      pending={neighbors.pending} section={openSection} origin={origin} runtimeClient={runtimeClient} conciergeClient={conciergeClient} filesClient={filesClient}
      onBack={() => { setSelected(null); setOpenSection(null); setOrigin(null); }} onPlans={openPlans}
      onTalkAbout={() => ask(talkAboutTask({ name: neighborName(friend), friendshipId: friend.friendship_id }))}
      onInterview={() => interview({ name: neighborName(friend), friendshipId: friend.friendship_id })}
      onLimit={per_hour => neighbors.apply({ operation: "set_limit", friendship_id: friend.friendship_id, per_hour })}
      onRemove={() => neighbors.apply({ operation: "remove", friendship_id: friend.friendship_id })} />}
    {adding && list?.can_invite && <AddNeighborDialog pending={neighbors.pending} error={neighbors.error}
      onClose={() => setAdding(false)}
      onSend={async email => {
        const ok = await neighbors.apply({ operation: "request", email });
        if (ok) { setAdding(false); interview({ name: email, email }); }
        return ok;
      }} />}
  </div>;
}

function NodeButton({ node, index, selected, paused, canInvite, onSelect }: {
  node: NeighborhoodNode; index: number; selected: boolean; paused: boolean; canInvite: boolean | undefined; onSelect: () => void;
}) {
  const style = { left: `${node.x}%`, top: `${node.y}%`, "--neighbor-from-x": `${(50 - node.x) * 2}%`, "--neighbor-from-y": `${(50 - node.y) * 2}%`,
    "--neighbor-delay": `${index * 45}ms` } as CSSProperties;
  if (node.kind === "add") {
    const label = canInvite === false ? t("{action} to add Neighbors", { action: plansAction(t("Upgrade")) }) : t("Add Neighbor");
    return <button type="button" data-neighbor-node className="neighbor-node neighbor-node--add" style={style}
      disabled={canInvite === undefined} title={canInvite === undefined ? t("Invitation eligibility is unavailable. Refresh Neighbors to check again.") : label}
      onClick={onSelect}>
      <span className="neighbor-node__disc" aria-hidden="true"><Plus size={20} /></span>
      <span className="neighbor-node__name">{label}</span>
    </button>;
  }
  if (node.kind === "invited") {
    const sent = node.createdAt * 1000;
    return <div className="neighbor-node neighbor-node--invited" style={style} data-status="invited" title={t("Waiting for {email} to accept. Sent {date}", { email: node.email, date: new Date(sent).toLocaleString(getLocale()) })}>
      <span className="neighbor-node__disc" aria-hidden="true"><Mail size={18} /></span>
      <span className="neighbor-node__name">{node.email}</span>
      <span className="neighbor-status"><span className="neighbor-dot" data-tone="muted" aria-hidden="true" />{t("invited {age}", { age: formatAge(sent, Date.now()) })}</span>
    </div>;
  }
  const nodeStatusLabel = paused ? t("disabled") : t(STATUS_LABEL[node.status]);
  return <button type="button" data-neighbor-node data-node-id={node.id} className="neighbor-node" style={style} data-status={node.status}
    title={node.email && node.email !== node.name ? node.name + " (" + node.email + ")" : node.name} aria-pressed={selected} aria-label={`${node.name}, ${nodeStatusLabel}`} onClick={onSelect} data-paused={paused || undefined}>
    <span className="neighbor-node__disc"><AccountAvatar url={node.photoURL} initial={accountInitials(node.name)} label="" size="node" />
      {paused && <span className="neighbor-pause-glyph" aria-hidden="true"><Pause size={12} /></span>}</span>
    <span className="neighbor-node__name">{node.name}</span>
    <span className="neighbor-status"><span className="neighbor-dot" data-tone={paused ? "muted" : node.status === "connected" ? "ok" : node.status === "request" ? "progress" : "muted"} aria-hidden="true" />{nodeStatusLabel}</span>
  </button>;
}

