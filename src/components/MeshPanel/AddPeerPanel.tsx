import { useEffect, useRef, useState } from "react";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { UI_BUTTON, UI_TEXT } from "../shared/design";
import { BusyState } from "../shared/BusyState";
import { Button } from "../shared/Button";
import { SettingsPill } from "../Settings/shared";
import { LockBadge } from "../billing/LockBadge";
import { meshMachineLockedView } from "../billing/lockSurfaces";
import { plansAction } from "../billing/purchaseSwitch";
import { DuplicateMachineNameHint } from "./DuplicateMachineNameHint";
import { MachineSessionControls } from "./MachineSessionControls";
import { useMyMachines, type MyMachines as MachinesController, type MyMachinesOptions } from "./useMyMachines";
import { failureMessage, type SelfRowView, type MachineRowView } from "./accountMachines";
import type { AccountMeshFailure } from "./accountMeshClient";
import { MachineGlyph } from "../shared/MachineGlyph";
import { machineLabel } from "../../lib/machineIdentity";
import { useMeshMachineIdentity } from "../../lib/useMeshMachineIdentities";
import { MachineJoinPreview, MachineIdentitySaveError } from "./MachineIdentityControls";
import { useMachineJoin } from "./MachineIdentityEditor";
import { t } from "../../i18n";

export interface MyMachinesProps extends MyMachinesOptions { onFailure: (operation: string, failure: AccountMeshFailure) => void }
const ACTION_BTN = `${UI_BUTTON.ghost} ${UI_BUTTON.compact}`;
const PRIMARY_BTN = `${UI_BUTTON.primary} ${UI_BUTTON.compact}`;
export default function MyMachines(props: MyMachinesProps) {
  return <MachineManagement machines={useMyMachines(props)} />;
}
export function MachineManagement({ machines }: { machines: MachinesController }) {
  const { view } = machines;
  if (view.kind === "loading") return machines.loadFailed
    ? <p role="status">Your machines could not be loaded.</p>
    : <BusyState inline label={t("Checking machine status")} phase="work" />;
  if (view.kind === "sign_in") return <section aria-label="My machines">
    <p role="status">{view.headline}</p>
    <MachineJoinAction signingIn={machines.signingIn} onSignIn={machines.signIn} onCancel={machines.cancelSignIn} />
  </section>;
  return <section aria-label="My machines" className="flex flex-col gap-3">
    <button type="button" disabled={machines.refreshing} className={ACTION_BTN} onClick={() => void machines.load()}>Refresh</button>
    {view.self && <SelfRow self={view.self} onRename={machines.renameSelf} onPlans={() => machines.openPlans(view.self!.installationId)} />}
    {view.machineLimit && !view.self && <button type="button" onClick={() => machines.openPlans("self")} className={ACTION_BTN}>{t("{action} for this machine", { action: plansAction(t("See plans")) })}</button>}
    <ul aria-label="Your account's machines" className="ct-card ct-card--quiet flex flex-col">
      {view.machines.length === 0 && <li>No other machines yet. Sign in with this account on another machine to connect automatically.</li>}
      {view.machines.map(row => {
        const failure = machines.failures.get(row.key);
        const rename = row.online && row.target && row.pairInstanceId
          ? { displayName: row.displayName, save: (name: string) => machines.rename(row, name) } : undefined;
        return <PeerMachineListRow key={row.key} row={row}>
          <p role="status" className={UI_TEXT.meta}>{row.detail}</p>
          <DuplicateMachineNameHint name={row.name} others={row.sameNameOthers} peerId={row.pairInstanceId ?? undefined} rename={rename} />
          {row.controls.plans && <button type="button" className={ACTION_BTN} onClick={() => machines.openPlans(row.key)}>{plansAction(t("See plans"))}</button>}
          {(row.canSignOut || row.controls.revoke || row.sameNameOthers) && <MachineSessionControls name={row.name} online={row.online === true} sameNameOthers={row.sameNameOthers} busy={machines.busy === row.key}
            onSignOut={row.canSignOut ? () => machines.revokeSession(row) : undefined}
            onRemove={row.controls.revoke ? alsoSignOut => machines.revoke(row, row.controls.revoke!, alsoSignOut) : undefined}
            identityPeer={row.online && row.target ? row.pairInstanceId ?? undefined : undefined}
            rename={rename} />}
          {failure && <InlineErrorNotice role="alert" description={{ title: t("Could not {operation}", { operation: failure.operation }), cause: failureMessage(failure.failure), raw: JSON.stringify(failure.failure), actions: [] }} />}
        </PeerMachineListRow>;
      })}
    </ul>
    {view.notes.map(note => <p key={note} role="status" className={UI_TEXT.metaMuted}>{note}</p>)}
    {(view.removed || view.reauthRequired) && <button type="button" className={PRIMARY_BTN} onClick={() => void machines.signIn()}>{view.removed ? t("Sign in and rejoin") : t("Sign in again")}</button>}
  </section>;
}

export function MachineJoinAction({ signingIn, onSignIn, onCancel, compact = false }: {
  signingIn: boolean;
  onSignIn: () => void | Promise<void>;
  onCancel?: () => void;
  compact?: boolean;
}) {
  const join = useMachineJoin(true);
  const [joining, setJoining] = useState(false);
  async function proceed() {
    setJoining(true);
    try { if (await join.beforeJoin()) await onSignIn(); }
    finally { setJoining(false); }
  }
  return <div className="grid gap-2">
    {!compact && join.view && join.value && <MachineJoinPreview name={join.view.name} value={join.value} onChange={join.setDraft} />}
    {join.error && <MachineIdentitySaveError error={join.error} retry={() => void proceed()} />}
    <div className={compact ? "relative" : "flex items-center gap-2"}>
      <Button size="sm" variant="primary" autoFocus={compact && !signingIn} loading={joining || signingIn}
        onClick={() => void proceed()}>{signingIn ? t("Signing in…") : !compact && join.view ? t("Join") : t("Sign in")}</Button>
      {onCancel && <Button size="sm" className={compact ? "absolute left-full top-0 ml-1" : undefined} onClick={onCancel}>Cancel</Button>}
    </div>
  </div>;
}

function PeerMachineListRow({ row, children }: { row: MachineRowView; children: React.ReactNode }) {
  const identity = useMeshMachineIdentity(row.pairInstanceId, Boolean(row.pairInstanceId));
  return <li className="p-3 flex flex-col gap-2" aria-label={machineLabel(row.name, identity, row.online ? "online" : row.detail)}>
    <div className="flex min-w-0 items-center gap-2"><MachineGlyph {...identity} size="tile" /><span className="truncate" title={row.name}>{row.name}</span></div>
    {children}
  </li>;
}

function SelfRow({ self, onRename, onPlans }: {
  self: SelfRowView;
  onRename: (name: string) => Promise<boolean>;
  onPlans: () => void;
}) {
  const identity = useMeshMachineIdentity();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const pending = useRef(false);
  const input = useRef<HTMLInputElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (editing || !returnFocus.current) return;
    returnFocus.current = false;
    button.current?.focus();
  }, [editing]);
  const close = () => {
    returnFocus.current = true;
    setEditing(false);
  };
  const save = async () => {
    const name = draft.trim();
    if (!name || pending.current) return;
    pending.current = true;
    setSaving(true);
    setFailure(null);
    try {
      if (await onRename(name)) close();
      else input.current?.focus();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t("Could not rename. Try again."));
      input.current?.focus();
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  return (
    <div role="group" aria-label={machineLabel(self.name, identity, t("this machine"))} className="ct-card ct-card--quiet p-3 flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <MachineGlyph {...identity} size="tile" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate font-medium text-[var(--ct-fg)]">{self.name}</span>
            <SettingsPill tone="accent" className="shrink-0 whitespace-nowrap">This machine</SettingsPill>
            {self.planLimited && <>
              <LockBadge view={meshMachineLockedView({ status: "over_limit" })} />
              <SettingsPill tone="amber" className="shrink-0 whitespace-nowrap">Over limit</SettingsPill>
            </>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {!editing && !self.readOnly && (
              <button
                type="button"
                ref={button}
                onClick={() => { setDraft(self.displayName ?? ""); setEditing(true); }}
                className={ACTION_BTN}
              >
                Rename this machine
              </button>
            )}
            <MachineSessionControls name={self.name} busy={saving} identityPeer={null} sameNameOthers={self.sameNameOthers} rename={self.readOnly ? undefined : { displayName: self.displayName, save: onRename }} />
          </div>
        </div>
      </div>
      <DuplicateMachineNameHint name={self.name} others={self.sameNameOthers} rename={self.readOnly ? undefined : { displayName: self.displayName, save: onRename }} />
      {self.planLimited && <div className="flex items-center justify-between gap-2">
        <span className={UI_TEXT.metaMuted}>This machine is outside your plan's machine limit.</span>
        <button type="button" aria-label={t("{action} for this machine", { action: plansAction(t("See plans")) })} onClick={onPlans} className={`${UI_BUTTON.accent} ${UI_BUTTON.compact}`}>{plansAction(t("See plans"))}</button>
      </div>}
      {editing && !self.readOnly && (
        <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <input
            ref={input}
            aria-label="Machine name"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") close(); }}
            className="ct-field flex-1"
            maxLength={128}
            autoFocus
          />
          <button type="submit" disabled={saving || !draft.trim()} aria-busy={saving} className={PRIMARY_BTN}>
            {saving ? t("Saving…") : t("Save")}
          </button>
          <button type="button" onClick={close} disabled={saving} className={ACTION_BTN}>Cancel</button>
        </form>
      )}
      {editing && failure && <InlineErrorNotice error={failure} operation={t("renaming the machine")} />}
    </div>
  );
}

