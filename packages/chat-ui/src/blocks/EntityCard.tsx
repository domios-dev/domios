import { Bot } from "lucide-react";
import { t } from "@codeterm/chat-core";
import { ChatBlockFrame, TONE_COLOR, type ChatBlockAction } from "./ChatBlockFrame";
import { useChatBlockHost, type EntityCardHost } from "./ChatBlockHost";
import { useLiveBinding } from "./liveBinding";
import { BlockNotice } from "./BlockNotice";
import { AGENT_STATE_LABEL, AGENT_STATE_TONE } from "./agentBlockModel";
import { REFERENCE_ICON, ReferenceChip } from "../codeterm/ReferenceChip";
import { entityKey, type EntityRef } from "../codeterm/entityMarkers";
import {
  ENTITY_LABEL,
  entityActions,
  entityMissingText,
  entityMuted,
  entityStatus,
  entitySummary,
  progressLabel,
  progressRatio,
  visibleFacts,
  visibleMembers,
  type EntityCardInfo,
  type EntityCardState,
  type EntityMember,
} from "./entityCardModel";
import "./entityCard.css";

const LOADING: EntityCardState = { kind: "loading" };

function useEntityState(ref: EntityRef): { host: EntityCardHost | undefined; entity: EntityRef; key: string; state: EntityCardState } {
  const { entities: host, mentionTabId } = useChatBlockHost();
  const entity = host?.scope?.(ref, mentionTabId) ?? ref;
  const key = entityKey(entity);
  return { host, entity, key, state: useLiveBinding(host?.binding, key, LOADING) };
}

/** A created Team, plan, workspace or app as a live card in one shared frame. */
export function EntityCard({ entity: marker, source }: { entity: EntityRef; source: string }) {
  const { host, entity, key, state } = useEntityState(marker);
  const kindLabel = t(ENTITY_LABEL[entity.kind]);
  const label = `${kindLabel} ${entity.id}`;
  const icon = REFERENCE_ICON[entity.kind];
  const name = `entity-${entity.kind}`;
  if (!host) return <BlockNotice name={name} source={source} label={label} text={t("{kind} cards are unavailable in this view.", { kind: kindLabel })} icon={icon} />;
  switch (state.kind) {
    case "loading":
      return <BlockNotice name={name} source={source} label={label} text={t("Looking for {kind} {id}…", { kind: kindLabel.toLowerCase(), id: entity.id })} icon={icon} />;
    case "missing":
      return <BlockNotice name={name} source={source} label={label} text={state.reason ?? entityMissingText(entity.kind)} icon={icon} missing />;
    case "unavailable":
      return <BlockNotice name={name} source={source} label={label} text={state.reason} icon={icon} />;
    case "ready":
      return <ReadyEntityCard entity={entity} info={state.info} host={host} entityKey={key} source={source} />;
  }
}

function ReadyEntityCard({ entity, info, host, entityKey: key, source }: { entity: EntityRef; info: EntityCardInfo; host: EntityCardHost; entityKey: string; source: string }) {
  const Icon = REFERENCE_ICON[entity.kind];
  const actions: ChatBlockAction[] = entityActions(entity.kind, info).map((action) => ({
    id: action.id === "entity" ? "open" : action.id,
    label: action.label,
    ariaLabel: `${action.label}: ${info.title}`,
    primary: action.primary,
    run: () => host.open(key, action.id),
  }));
  const machine = info.machine ?? entity.peer;
  const summary = entitySummary(info.members, machine);
  const outboundTitle = info.askTitle ?? info.title;
  return (
    <ChatBlockFrame
      name={`entity-${entity.kind}`}
      source={source}
      title={info.title}
      askTitle={outboundTitle}
      icon={<Icon size={14} aria-hidden="true" />}
      status={entityStatus(info.state)}
      summary={summary}
      body={<EntityBody info={info} host={host} />}
      details={(
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          <dt>{t(ENTITY_LABEL[entity.kind])}</dt><dd className="m-0 break-all font-mono">{entity.id}</dd>
          {machine && <><dt>Machine</dt><dd className="m-0">{machine}</dd></>}
        </dl>
      )}
      actions={actions}
      // i18n-ignore: askText is sent to an agent and must stay English
      askText={`About the ${ENTITY_LABEL[entity.kind].toLowerCase()} ${outboundTitle} (\`${source}\`): `}
      muted={entityMuted(info.state)}
      pinnable={false}
    />
  );
}

function EntityBody({ info, host }: { info: EntityCardInfo; host: EntityCardHost }) {
  const { shown, hidden } = visibleMembers(info.members);
  const facts = visibleFacts(info.facts);
  return (
    <div className="ct-entity">
      {info.goal && <p className="ct-entity__goal" title={info.goal}>{info.goal}</p>}
      {shown.length > 0 && (
        <ul className="ct-entity__roster" aria-label="Members">
          {shown.map((member) => <MemberTile key={member.tabId} member={member} host={host} />)}
          {hidden > 0 && <li className="ct-entity__more">{t("+{count} more", { count: hidden })}</li>}
        </ul>
      )}
      {info.progress && <Progress progress={info.progress} label={progressLabel(info.progress, info.title)} />}
      {facts.length > 0 && (
        <dl className="ct-entity__facts">
          {facts.map((fact) => (
            <div key={fact.label} className="ct-entity__fact">
              <dt>{fact.label}</dt>
              <dd title={fact.value}>{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function MemberTile({ member, host }: { member: EntityMember; host: EntityCardHost }) {
  const state = t(AGENT_STATE_LABEL[member.state]);
  const model = member.model ?? member.provider;
  return (
    <li className="min-w-0">
      <button type="button" className="ct-entity__member" data-member-state={member.state}
        aria-label={[member.name, member.role, model, state].filter(Boolean).join(", ")}
        onClick={(event) => { event.stopPropagation(); host.openMember(member.tabId); }}>
        <span className="ct-entity__avatar" aria-hidden="true">
          {host.renderAvatar?.(member) ?? <Bot size={13} />}
          <span className="ct-entity__dot" style={{ background: TONE_COLOR[AGENT_STATE_TONE[member.state]] }} />
        </span>
        <span className="ct-entity__who">
          <span className="ct-entity__name-row">
            <span className="ct-entity__name">{member.name}</span>
            {member.role && <span className="ct-card__chip">{member.role}</span>}
          </span>
          <span className="ct-entity__line">{[model, state].filter(Boolean).join(" · ")}</span>
        </span>
      </button>
    </li>
  );
}

function Progress({ progress, label }: { progress: NonNullable<EntityCardInfo["progress"]>; label: string }) {
  const ratio = progressRatio(progress);
  return (
    <div className="ct-entity__progress">
      <div className="ct-entity__progress-row">
        <span className="ct-entity__progress-label" title={label}>{label}</span>
        <span className="ct-entity__progress-count">{progress.total ? t("{done} of {total} done", { done: progress.done, total: progress.total }) : t("No tasks yet")}</span>
      </div>
      <div className="ct-entity__track" role="progressbar" aria-label={t("{label} progress", { label })}
        aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
        <span className="ct-entity__fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
      </div>
    </div>
  );
}

/** The same entity inside a sentence: a reference chip that opens it. */
export function EntityChip({ entity: marker }: { entity: EntityRef }) {
  const { host, entity, key, state } = useEntityState(marker);
  const ready = state.kind === "ready";
  const machine = (ready ? state.info.machine : undefined) ?? entity.peer;
  const fullRef = machine ? `${entity.kind} ${entity.id} on ${machine}` : `${entity.kind} ${entity.id}`;
  // A closed entity keeps its name, like the card's closed note; only an unknown id is Missing.
  const closed = state.kind === "missing" ? state.closed : undefined;
  const status = closed ? t("Closed") : state.kind === "missing" ? t("Missing") : state.kind === "unavailable" ? t("Unavailable") : state.kind === "loading" && host ? t("Loading") : undefined;
  return <ReferenceChip kind={entity.kind} label={ready ? state.info.title : closed ?? entity.id} fullRef={fullRef}
    status={status} disabled={!ready} state={ready ? "resolved" : closed ? "closed" : state.kind}
    // A chip has no result line; its card form reports a failed open.
    onOpen={() => void Promise.resolve(host?.open(key, "entity")).catch(() => undefined)} />;
}
