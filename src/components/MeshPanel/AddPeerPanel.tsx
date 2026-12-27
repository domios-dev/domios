import { useState } from "react";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { UI_BUTTON, UI_TEXT } from "../shared/design";
import { BusyState } from "../shared/BusyState";
import { Button } from "../shared/Button";
import { SettingsPill } from "../Settings/shared";
import { LockBadge } from "../billing/LockBadge";
import { meshMachineLockedView } from "../billing/lockSurfaces";
import { plansAction } from "../billing/purchaseSwitch";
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
  function folded(row: MachineRowView): "signin" | "removed" | false {
    if (row.status === "revoked") return "removed";
    return ["signed_out", "expired", "membership_expired"].includes(row.status) ? "signin" : false;
  }
  function renderFold(label: string, rows: MachineRowView[]) {
    if (rows.length === 0) return null;
    return <li><details>
      <summary className="cursor-pointer py-3 text-sm text-[var(--ct-fg)]"><span aria-hidden="true" className={`mr-2 inline-block h-1.5 w-1.5 rounded-full ${label === t("Sign-in needed") ? "bg-[var(--ct-yellow)]" : "bg-[var(--ct-muted-fg)]"}`} />{label} · {rows.length}</summary>
      <ul className="flex flex-col" aria-label={label}>{rows.map(renderMachine)}</ul>
    </details></li>;
  }
  function renderFailure(row: MachineRowView) {
    const failure = machines.failures.get(row.key);
    return failure && <InlineErrorNotice role="alert" description={{ title: t("Could not {operation}", { operation: failure.operation }), cause: failureMessage(failure.failure), raw: JSON.stringify(failure.failure), actions: [] }} />;
  }
  function renderMachine(row: MachineRowView) {
    const rename = row.online && row.target && row.pairInstanceId
      ? { displayName: row.displayName, save: (name: string) => machines.rename(row, name) } : undefined;
    return <PeerMachineListRow key={row.key} row={row} menu={<MachineSessionControls name={row.name}
      online={row.online === true} sameNameOthers={row.sameNameOthers} busy={machines.busy === row.key}
      onSignOut={row.canSignOut ? () => machines.revokeSession(row) : undefined}
      onRemove={row.controls.revoke ? alsoSignOut => machines.revoke(row, row.controls.revoke!, alsoSignOut) : undefined}
      identityPeer={row.online && row.target ? row.pairInstanceId ?? undefined : undefined} rename={rename} />}>
      {row.controls.plans && <button type="button" className={ACTION_BTN} onClick={() => machines.openPlans(row.key)}>{plansAction(t("See plans"))}</button>}
      {!folded(row) && renderFailure(row)}
    </PeerMachineListRow>;
  }
  const duplicateNames = [...new Set([...(view.self?.sameNameOthers ? [view.self.name] : []), ...view.machines.filter(row => row.sameNameOthers).map(row => row.name)])];
  return <section aria-label="My machines" className="flex flex-col gap-3">
    <button type="button" disabled={machines.refreshing} className={ACTION_BTN} onClick={() => void machines.load()}>Refresh</button>
    {view.self && <SelfRow self={view.self} onRename={machines.renameSelf} onPlans={() => machines.openPlans(view.self!.installationId)} />}
    {view.machineLimit && !view.self && <button type="button" onClick={() => machines.openPlans("self")} className={ACTION_BTN}>{t("{action} for this machine", { action: plansAction(t("See plans")) })}</button>}
    <ul aria-label="Your account's machines" className="flex flex-col">
      {view.machines.length === 0 && <li>No other machines yet. Sign in with this account on another machine to connect automatically.</li>}
      {view.machines.filter(row => !folded(row)).map(renderMachine)}
      {renderFold(t("Sign-in needed"), view.machines.filter(row => folded(row) === "signin"))}
      {renderFold(t("Removed"), view.machines.filter(row => folded(row) === "removed"))}
    </ul>
    {view.machines.filter(row => folded(row) && machines.failures.has(row.key)).map(row => <div key={row.key} className="grid gap-1">
      <span className="text-sm font-medium text-[var(--ct-fg)]">{row.name}</span>
      {renderFailure(row)}
    </div>)}
    {duplicateNames.length > 0 && <details className={UI_TEXT.metaMuted}>
      <summary className="cursor-pointer">{t("Duplicate names")} · {duplicateNames.length}</summary>
      <p>{duplicateNames.join(", ")} · {t("Use a computer’s menu to rename it.")}</p>
    </details>}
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

function PeerMachineListRow({ row, menu, children }: { row: MachineRowView; menu: React.ReactNode; children: React.ReactNode }) {
  const identity = useMeshMachineIdentity(row.pairInstanceId, Boolean(row.pairInstanceId));
  return <li className="py-3 flex flex-col gap-2" aria-label={machineLabel(row.name, identity, row.online ? "online" : row.detail)}>
    <div className="grid min-w-0 grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-2">
      <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${row.online ? "bg-[var(--ct-green)]" : "bg-[var(--ct-muted-fg)]"}`} />
      <MachineGlyph {...identity} size="tile" />
      <div className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-[var(--ct-fg)]" title={row.name}>{row.name}</span>
        <span className={`block text-xs ${row.online ? "text-[var(--ct-muted-fg)]" : "text-[var(--ct-fg)]"}`}>{row.detail}</span>
      </div>
      <div className="contents">{menu}</div>
    </div>
    {children}
  </li>;
}

function SelfRow({ self, onRename, onPlans }: {
  self: SelfRowView;
  onRename: (name: string) => Promise<boolean>;
  onPlans: () => void;
}) {
  const identity = useMeshMachineIdentity();
  return <div role="group" aria-label={machineLabel(self.name, identity, t("this machine"))} className="flex flex-col gap-2 py-3">
    <div className="flex min-w-0 items-center gap-2">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ct-green)]" />
      <MachineGlyph {...identity} size="tile" />
      <div className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-[var(--ct-fg)]" title={self.name}>{self.name}</span>
        <span className={UI_TEXT.metaMuted}>{t("This machine")}</span>
      </div>
      {self.planLimited && <><LockBadge view={meshMachineLockedView({ status: "over_limit" })} /><SettingsPill tone="amber">Over limit</SettingsPill></>}
      <MachineSessionControls name={self.name} busy={false} identityPeer={null} sameNameOthers={self.sameNameOthers}
        rename={self.readOnly ? undefined : { displayName: self.displayName, save: onRename }} />
    </div>
    {self.planLimited && <div className="flex flex-wrap items-center justify-between gap-2">
      <span className={UI_TEXT.metaMuted}>This machine is outside your plan's machine limit.</span>
      <button type="button" aria-label={t("{action} for this machine", { action: plansAction(t("See plans")) })} onClick={onPlans} className={ACTION_BTN}>{plansAction(t("See plans"))}</button>
    </div>}
  </div>;
}
