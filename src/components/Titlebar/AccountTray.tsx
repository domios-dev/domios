import { createNoticePublisher } from "../../lib/notices";
import { useState } from "react";
import { useEnrollmentNotice } from "../Settings/useAccountEnrollmentFailure";
import { UserRound } from "lucide-react";
import { BusyState } from "../shared/BusyState";
import { ACCOUNT_ENTRY_OPTIONS, SIGN_IN_PROVIDER_OPTIONS, type SignInOption } from "../Settings/accountSignInOptions";
import { useAccount } from "../Settings/useAccount";
import { useDesktopBilling } from "../billing/useDesktopBilling";
import { useAccountPlan } from "../Settings/useAccountPlan";
import { billingFailureToast, signInFailureToast } from "../Settings/accountFailureToast";
import { DropdownMenu, type DropdownMenuEntry } from "../shared/DropdownMenu";
import { Skeleton, SkeletonBlock } from "../shared/Skeleton";
import { UI_TRAY_BTN } from "../shared/design";
import { communityMenu } from "../shared/CommunityLinks";
import { legalMenuItems } from "../shared/LegalLinks";
import { accountTrayModel, type PlanBadge } from "./accountTrayModel";
import { SelfSessionSignOut } from "./SelfSessionSignOut";
import { SESSION_REVOKED_MESSAGE } from "../Settings/accountModel";
import { AccountAvatar } from "./AccountAvatar";
import { AccountSignInCard } from "./AccountSignInCard";
import { Button } from "../shared/Button";
import { FIRST_RUN_DISABLED_REASON } from "../../lib/firstRunGate";
import { plansAction } from "../billing/purchaseSwitch";
import { useMultiplexer } from "../../store/multiplexer/context";
import { MachineJoinPreview, MachineIdentitySaveError } from "../MeshPanel/MachineIdentityControls";
import { useMachineJoin } from "../MeshPanel/MachineIdentityEditor";
import { t } from "../../i18n";

/** Who is signed in and on which plan: information, not actions, so it sits above the menu items and never takes focus. */
function AccountHeader({ identity, email, avatarUrl, initial, badge, summary }: {
  identity: string; email: string | null; avatarUrl: string | null; initial: string; badge: PlanBadge | null; summary: string;
}) {
  return <div className="ct-menu-head ct-account-head" role="group" aria-label={`${identity}${email && email !== identity ? `, ${email}` : ""}. ${summary}`} data-testid="account-menu-head">
    <div className="ct-menu-identity">
      <AccountAvatar url={avatarUrl} initial={initial} label="" size="menu" />
      <span className="ct-menu-identity__text">
        <span className="ct-menu-identity__title">{identity}</span>
        {email && email !== identity && <span className="ct-menu-identity__subtitle">{email}</span>}
      </span>
    </div>
    <div className="ct-account-plan">
      {badge ? <>
        <span className="ct-plan-badge" data-tier={badge.tier}>{badge.admin ? t("Admin · {name}", { name: badge.name }) : badge.name}</span>
        {badge.verifying && <span role="status">Verifying</span>}
        {badge.unverified && <span role="status">{badge.unverified}</span>}
      </> : <span className="ct-plan-status" data-tone="inactive">Plan unavailable</span>}
    </div>
  </div>;
}

export function AccountTray({ onOpenPlans, locked = false }: { onOpenPlans: () => void; locked?: boolean }) {
  const { upsertToast } = useMultiplexer();
  const account = useAccount((message) => createNoticePublisher({ upsertToast })({
    kind: "toast", id: "account-sign-out-failure", title: t("Sign-out status"), detail: message,
    severity: "Warning", tabId: null, workspaceId: null,
  }));
  const billing = useAccountPlan(account.model.kind === "signed_in" ? account.model.identity.uid : null);
  const [open, setOpen] = useState(false);
  const enrollmentNotice = useEnrollmentNotice(account.model.kind === "signed_in" ? account.model.identity.uid : null);
  // Read from sign-in, not on open, so the first opening already knows which subscription action applies.
  const desktopBilling = useDesktopBilling(account.model.kind === "signed_in" ? account.model.identity.uid : null);
  const hasPaidSubscription = !!desktopBilling.subscription?.paid_subscription;
  const subscriptionKnown = !desktopBilling.loading || desktopBilling.subscription !== null;
  const model = accountTrayModel(account.model, billing.plan);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const pending = model.kind === "pending";
  const join = useMachineJoin(open && model.kind === "signed_out");
  const [retryHint, setRetryHint] = useState<SignInOption["hint"]>();
  const startSignIn = async (hint: SignInOption["hint"]) => {
    setRetryHint(hint);
    if (!await join.beforeJoin()) { setOpen(true); return; }
    const failure = await account.signIn(hint);
    if (!failure) return;
    createNoticePublisher({ upsertToast })(signInFailureToast(failure, () => startSignIn(hint)));
  };
  const manageSubscription = async () => {
    const failure = await billing.manage();
    if (!failure) return;
    createNoticePublisher({ upsertToast })(billingFailureToast(failure, "managing your subscription", billing.plan?.status,
      () => manageSubscription()));
  };
  const signInEntry = (option: SignInOption): DropdownMenuEntry =>
    ({ label: account.signingIn && (retryHint ?? ACCOUNT_ENTRY_OPTIONS[0].hint) === option.hint ? t("Signing in…") : option.label, icon: option.icon, disabled: pending || account.signingIn, keepOpen: true, onClick: () => void startSignIn(option.hint) });
  const items: DropdownMenuEntry[] = model.kind === "signed_in" ? [
    ...(model.signInRequired ? [{ label: account.signingIn ? t("Signing in…") : t("Sign in again"), icon: ACCOUNT_ENTRY_OPTIONS[0].icon,
      description: t("Your plan is active; this machine needs a fresh sign-in to unlock it."),
      disabled: pending || account.signingIn, onClick: () => void startSignIn(ACCOUNT_ENTRY_OPTIONS[0].hint) }] : []),
    { label: !subscriptionKnown ? t("Checking subscription…")
      : hasPaidSubscription ? billing.pending ? t("Opening subscription…") : t("Manage subscription") : plansAction(t("Upgrade")),
      disabled: billing.pending || !subscriptionKnown, onClick: () => { if (hasPaidSubscription) void manageSubscription(); else onOpenPlans(); } },
    ...legalMenuItems(["terms", "privacy"]),
    { separator: true, key: "sign-out" },
    { label: t("Sign out this machine"), onClick: () => setConfirmSignOut(true) },
    { label: t("Sign out"), onClick: () => void account.signOut() },
  ] : pending ? [
    { label: t("Loading account…"), disabled: true },
  ] : [
    ...ACCOUNT_ENTRY_OPTIONS.map(signInEntry),
    { separator: true, key: "account-methods" },
    ...SIGN_IN_PROVIDER_OPTIONS.map(signInEntry),
  ];
  if (account.cancelSignIn) items.unshift({ label: t("Cancel sign-in"), onClick: () => void account.cancelSignIn?.() });
  if (model.kind === "signed_in" && enrollmentNotice) items.unshift({ label: enrollmentNotice, disabled: true });
  if (account.model.kind === "signed_in" && account.model.sessionOnly) {
    items.unshift({label: t("Signed in for this session only"), description: t("Secure storage is unavailable. Sign in again after restarting Domios."), disabled: true});
  }
  if (locked && model.kind === "signed_in") {
    for (const item of items) {
      if (!("separator" in item) && !("items" in item)) {
        item.disabled = true;
        item.title = t(FIRST_RUN_DISABLED_REASON);
      }
    }
  }
  const signedOutNotice = account.model.kind === "signed_out"
    ? account.model.sessionRevoked ? t(SESSION_REVOKED_MESSAGE) : account.model.targetMismatch
    : undefined;
  const community = communityMenu();
  if (locked) community.items = community.items.map((item) => ({ ...item, disabled: true, title: t(FIRST_RUN_DISABLED_REASON) }));
  items.push({separator:true,key:"community"},community);
  const signedOutHeader = <>
    {/* A short, human note that wraps inside the menu; the technical detail stays in its tooltip. */}
    {signedOutNotice && <p role="status" title={signedOutNotice} className="m-0 max-w-[17rem] px-3 pb-1.5 pt-2 text-[12px] leading-[1.45] text-[var(--ct-muted-fg)]">
      {account.model.kind === "signed_out" && !account.model.sessionRevoked
        ? t("This Domios build uses a different account server. Sign in again to continue.")
        : signedOutNotice}
    </p>}
    {account.model.kind === "error" && account.model.failure && !account.signingIn && <div role="alert" className="flex max-w-[17rem] flex-col items-start gap-2 px-3 pb-1.5 pt-2 text-[12px] leading-[1.45]">
      <p className="m-0 text-[var(--ct-red)]">{account.model.message}</p>
      <Button type="button" variant="outline" size="compact" onClick={() => void startSignIn(retryHint ?? ACCOUNT_ENTRY_OPTIONS[0].hint)}>Retry</Button>
    </div>}
    {join.view && join.value && <div className="px-3 py-2 text-xs">
      <MachineJoinPreview name={join.view.name} value={join.value} onChange={join.setDraft} />
      {join.error && retryHint && <MachineIdentitySaveError error={join.error} retry={() => void startSignIn(retryHint)} />}
    </div>}
  </>;
  return <div className="flex items-center">
    {confirmSignOut && <SelfSessionSignOut onClose={() => setConfirmSignOut(false)} />}
    <DropdownMenu menuLabel={model.kind === "signed_in" ? t("Account: {identity}, {plan}", { identity: model.identity, plan: model.plan }) : t("Account")} items={items} onOpenChange={setOpen} focusOnPointerOpen
      header={<>{model.kind === "signed_in" ? <AccountHeader identity={model.identity} email={model.email} avatarUrl={model.avatarUrl} initial={model.initial} badge={model.badge} summary={model.plan} /> : signedOutHeader}
        {account.signingIn && account.loginDetails && <AccountSignInCard key={account.loginDetails.attempt_id} details={account.loginDetails} submit={account.submitCallback} />}</>} trigger={
      <button type="button" className={UI_TRAY_BTN} aria-label={billing.pending ? t("Opening subscription") : model.name}
        title={billing.pending ? t("Opening subscription…") : model.name} aria-haspopup="menu" aria-expanded={open} aria-busy={pending || billing.pending}>
        {pending
          ? <Skeleton inline><SkeletonBlock shape="circle" width={20} height={20} /></Skeleton>
          : billing.pending
            ? <BusyState inline hideLabel dotSize="small" label={t("Opening subscription")} />
          : model.kind === "signed_in"
            ? <AccountAvatar url={model.avatarUrl} initial={model.initial} label={t("{identity} avatar", { identity: model.identity })} size="tray" />
            : <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--ct-fg)_10%,transparent)] text-[var(--ct-fg)]" aria-hidden="true">
              <UserRound size={13} />
            </span>}
      </button>
    } />
  </div>;
}
