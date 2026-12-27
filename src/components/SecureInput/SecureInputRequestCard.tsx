import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, ExternalLink, Lock, X } from "lucide-react";
import { BlockButton } from "@codeterm/chat-ui";
import { MotionSpinner } from "@codeterm/chat-ui/MotionSpinner";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  canRetrySecureInput,
  isFailedSecureInputDelivery,
  isVerifiedOfficialHttpsUrl,
} from "./secureInputUiModel";
import {
  SECURE_INPUT_EXPIRED,
  SECURE_INPUT_UNCERTAIN,
  secureInputActionLabel,
  secureInputAssurance,
  secureInputDeliveredLabel,
  secureInputMeta,
  secureInputPlaceholder,
  secureInputProgressLabel,
  secureInputRefusedLabel,
  secureInputTitle,
} from "./secureInputCopy";
import { t } from "../../i18n";

export type SecureInputKind = "code" | "token" | "password" | "key";
export type SecureInputStatus =
  | "pending"
  | "submitting"
  | "delivered"
  | "refused"
  | "expired"
  | "uncertain";

export type PluginInputMode = "one_shot" | "persistent";

export interface SecureInputPluginMeta {
  pluginId: string;
  displayName: string;
  slot: string;
  mode: PluginInputMode;
  reason: string;
  vaultName?: string | null;
}

export interface SecureInputLoginMethodOption {
  id: string;
  label: string;
  paidBilling?: boolean;
}

export interface SecureInputBrowserAction {
  url: string;
  destinationHost: string;
  accountLabel?: string | null;
  billingMode?: string | null;
  cliAuthState?: string | null;
  sdkAuthState?: string | null;
  entitlementState?: string | null;
  nextAction?: string | null;
  recoveryAction?: string | null;
  callbackSupported?: boolean | null;
}

export type SecureInputConsumer =
  | {
      type: "provider_login";
      tab_id: string;
      provider_id?: string | null;
      account?: string | null;
      login_id?: string | null;
      session_id?: string | null;
      nonce?: string | null;
      epoch?: number | null;
      method_id?: string | null;
    }
  | {
      type: "vault_slot";
      name: string;
      overwrite?: boolean;
    }
  | {
      type: "provider_key";
      provider_id: string;
      tab_id?: string | null;
      method_id?: string | null;
    }
  | {
      type: "plugin_input";
      plugin_id: string;
      slot: string;
    };

export interface SecureInputRequestView {
  requestId: string;
  targetInstallationId: string;
  targetMachineName: string;
  isRemote: boolean;
  consumer: SecureInputConsumer;
  targetLabel: string;
  kind: SecureInputKind;
  reason: string;
  status: SecureInputStatus;
  reasonDetail?: string | null;
  refusalCode?: string | null;
  retriedAs?: string | null;
  pluginInput?: SecureInputPluginMeta | null;
  browserAction?: SecureInputBrowserAction | null;
  requesterTabId?: string | null;
  requesterPeerId?: string | null;
  targetProfile?: string | null;
  awaitingOwnerStart?: boolean;
  ownerStartMethods?: readonly SecureInputLoginMethodOption[] | null;
  allowAgentAccessToggle?: boolean;
  defaultAgentAccess?: boolean;
  vaultDestination?: string | null;
  agentUsable?: boolean | null;
  createdAtMs: number;
  expiresAtMs: number;
}

interface Props {
  request: SecureInputRequestView;
  onSubmit: (
    requestId: string,
    value: string,
    expectedInstallationId: string,
    allowAgentAccess?: boolean,
  ) => Promise<SecureInputRequestView>;
  onRefuse: (requestId: string) => Promise<void>;
  onRefreshBrowserAction?: (requestId: string) => Promise<SecureInputRequestView | null>;
  onAuthorizeProviderLoginStart?: (
    requestId: string,
    expectedInstallationId: string,
    methodId: string,
  ) => Promise<SecureInputRequestView | null>;
  onRetry?: (requestId: string) => Promise<void>;
  onDismiss?: (requestId: string) => void;
  /** Called when the card settles while focus was inside it, so the composer takes focus back. */
  onReturnFocus?: () => void;
}

const TERMINAL_OR_LOCKED_STATUSES: ReadonlySet<SecureInputStatus> = new Set([
  "delivered",
  "uncertain",
  "refused",
  "expired",
]);

const CARD_STYLE = { "--ct-card-tone": "var(--ct-accent)" } as CSSProperties;
const MUTED: CSSProperties = { color: "var(--ct-muted-fg)" };
const ERROR_LINE: CSSProperties = { color: "var(--ct-err)" };

function containsSecretVariant(text: string, raw: string): boolean {
  if (raw.length > 0 && text.includes(raw)) return true;
  const trimmed = raw.trim();
  return trimmed.length > 0 && text.includes(trimmed);
}

function settledLine(request: SecureInputRequestView): { text: ReactNode; color: string } {
  switch (request.status) {
    case "delivered":
      return {
        text: (
          <>
            <Check size={13} aria-hidden="true" className="shrink-0" style={{ color: "var(--ct-ok)" }} />
            <span>{secureInputDeliveredLabel(request)}</span>
          </>
        ),
        color: "var(--ct-muted-fg)",
      };
    case "uncertain":
      return { text: <span>{t(SECURE_INPUT_UNCERTAIN)}</span>, color: "var(--ct-warn)" };
    case "refused":
      return {
        text: <span>{secureInputRefusedLabel(request)}</span>,
        color: isFailedSecureInputDelivery(request) ? "var(--ct-err)" : "var(--ct-muted-fg)",
      };
    default:
      return { text: <span>{t(SECURE_INPUT_EXPIRED)}</span>, color: "var(--ct-muted-fg)" };
  }
}

function initialAgentAccess(request: SecureInputRequestView): boolean {
  if (request.allowAgentAccessToggle !== true) return false;
  return request.defaultAgentAccess ?? true;
}

export function SecureInputRequestCard({
  request,
  onSubmit,
  onRefuse,
  onRefreshBrowserAction,
  onAuthorizeProviderLoginStart,
  onRetry,
  onDismiss,
  onReturnFocus,
}: Props) {
  const [value, setValue] = useState("");
  const [allowAgentAccess, setAllowAgentAccess] = useState<boolean>(
    () => initialAgentAccess(request),
  );
  const [submitting, setSubmitting] = useState(false);
  const [refreshingAction, setRefreshingAction] = useState(false);
  const [startingLogin, setStartingLogin] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [selectedStartMethodId, setSelectedStartMethodId] = useState<string>(() => {
    const methods = request.ownerStartMethods ?? [];
    const nonPaid = methods.find((m) => !m.paidBilling);
    return nonPaid?.id ?? methods[0]?.id ?? "";
  });
  const [localError, setLocalError] = useState<string | null>(null);
  const [settled, setSettled] = useState<SecureInputRequestView>(request);
  const inputRef = useRef<HTMLInputElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const focusWithinRef = useRef(false);

  useEffect(() => {
    setAllowAgentAccess(initialAgentAccess(request));
  }, [request.requestId, request.allowAgentAccessToggle, request.defaultAgentAccess]);

  useEffect(() => {
    // Never downgrade a locally observed terminal/uncertain status back to pending or submitting (P1-5).
    setSettled((prev) => {
      if (prev.requestId !== request.requestId) return request;
      if (
        TERMINAL_OR_LOCKED_STATUSES.has(prev.status) &&
        (request.status === "pending" || request.status === "submitting")
      ) {
        return prev;
      }
      return request;
    });
  }, [request]);

  const status = settled.status;
  const isSettled = TERMINAL_OR_LOCKED_STATUSES.has(status);
  const locked = submitting || status !== "pending";
  const title = secureInputTitle(settled);

  useEffect(() => {
    if (!isSettled || !focusWithinRef.current) return;
    focusWithinRef.current = false;
    // The focused field is gone once the card settles; only reclaim focus nobody else has taken since.
    const active = document.activeElement;
    if (active && active !== document.body && !sectionRef.current?.contains(active)) return;
    onReturnFocus?.();
  }, [isSettled, onReturnFocus]);

  const clearValue = () => {
    if (inputRef.current) inputRef.current.value = "";
    setValue("");
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const raw = value;
    if (!raw.trim()) return;
    clearValue();
    setSubmitting(true);
    setLocalError(null);
    setSettled((prev) => ({ ...prev, status: "submitting" }));
    try {
      const updated = await onSubmit(
        settled.requestId,
        raw,
        settled.targetInstallationId,
        settled.allowAgentAccessToggle ? allowAgentAccess : false,
      );
      setSettled(updated);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setLocalError(containsSecretVariant(text, raw) ? t("Submission failed.") : text);
      setSettled((prev) => ({ ...prev, status: "uncertain" }));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRefuse = async () => {
    if (submitting || status !== "pending") return;
    clearValue();
    setSubmitting(true);
    setLocalError(null);
    try {
      await onRefuse(settled.requestId);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetry = async () => {
    if (!onRetry || retrying) return;
    setRetrying(true);
    setLocalError(null);
    try {
      await onRetry(settled.requestId);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  };

  const handleRefreshBrowserAction = async () => {
    if (!onRefreshBrowserAction || locked || refreshingAction) return;
    setRefreshingAction(true);
    setLocalError(null);
    try {
      const updated = await onRefreshBrowserAction(settled.requestId);
      if (updated) {
        setSettled(updated);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingAction(false);
    }
  };

  useEffect(() => {
    const methods = settled.ownerStartMethods ?? [];
    if (methods.length === 0) return;
    if (!methods.some((m) => m.id === selectedStartMethodId)) {
      const nonPaid = methods.find((m) => !m.paidBilling);
      setSelectedStartMethodId(nonPaid?.id ?? methods[0].id);
    }
  }, [settled.ownerStartMethods, selectedStartMethodId]);

  const handleAuthorizeProviderLoginStart = async () => {
    if (!onAuthorizeProviderLoginStart || locked || startingLogin || !selectedStartMethodId) return;
    setStartingLogin(true);
    setLocalError(null);
    try {
      const updated = await onAuthorizeProviderLoginStart(
        settled.requestId,
        settled.targetInstallationId,
        selectedStartMethodId,
      );
      if (updated) {
        setSettled(updated);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingLogin(false);
    }
  };

  const handleFieldKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    clearValue();
  };

  const sectionProps = {
    ref: sectionRef,
    "aria-label": t("Secret request: {title}", { title }),
    "data-request-id": settled.requestId,
    "data-status": status,
    onFocus: () => {
      focusWithinRef.current = true;
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      const next = event.relatedTarget as Node | null;
      if (next && !event.currentTarget.contains(next)) focusWithinRef.current = false;
    },
  };

  const errorLine = localError && (
    <p role="alert" className="mt-1 text-[11px]" style={ERROR_LINE}>
      {localError}
    </p>
  );

  if (isSettled) {
    const line = settledLine(settled);
    return (
      <section {...sectionProps} className="ct-card ct-card--quiet px-3 py-1.5 text-xs" style={MUTED}>
        <div className="flex min-h-6 items-center gap-2">
          <p role="status" className="flex min-w-0 flex-1 items-center gap-2" style={{ color: line.color }}>
            {line.text}
          </p>
          {onRetry && canRetrySecureInput(settled) && (
            <BlockButton
              type="button"
              disabled={retrying}
              onClick={() => {
                void handleRetry();
              }}
              className="shrink-0"
            >
              Try again
            </BlockButton>
          )}
          {onDismiss && (
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => onDismiss(settled.requestId)}
              className="ct-tool-action shrink-0"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
        {errorLine}
      </section>
    );
  }

  const meta = secureInputMeta(settled);
  const browserAction =
    status === "pending" &&
    settled.browserAction &&
    isVerifiedOfficialHttpsUrl(
      settled.browserAction.url,
      settled.browserAction.destinationHost,
    )
      ? settled.browserAction
      : null;
  const awaitingOwnerStart =
    status === "pending" &&
    settled.consumer.type === "provider_login" &&
    settled.awaitingOwnerStart === true;
  const acceptsCodeInput = !awaitingOwnerStart && browserAction?.callbackSupported !== false;
  return (
    <section {...sectionProps} className="ct-card" style={CARD_STYLE}>
      <div className="ct-card__head">
        <span className="ct-card__icon" aria-hidden="true">
          <Lock size={14} />
        </span>
        <div className="flex min-w-0 flex-col">
          <span className="ct-card__title">{title}</span>
          <span
            className="ct-card__meta truncate"
            style={meta.warn ? { color: "var(--ct-warn)" } : undefined}
          >
            {meta.text}
          </span>
        </div>
      </div>
      <div className="ct-card__body">
        <p className="text-xs" style={{ color: "var(--ct-fg)" }}>
          {settled.reason}
        </p>
        {settled.consumer.type === "vault_slot" && settled.vaultDestination?.trim() && (
          <p className="mt-1 text-[11px]" style={MUTED}>
            {t("Will be saved in {destination}.", { destination: settled.vaultDestination.trim() })}
          </p>
        )}
        {browserAction && (
          <div className="mt-2 flex flex-col gap-1.5 rounded-lg border border-[var(--ct-border)] px-2.5 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" style={MUTED}>
              <span>{t("Destination: {host}", { host: browserAction.destinationHost })}</span>
              <span>{t("Target: {machine}", { machine: settled.targetMachineName })}</span>
              {browserAction.accountLabel && <span>{t("Account: {account}", { account: browserAction.accountLabel })}</span>}
              {settled.targetProfile && <span>{t("Profile: {profile}", { profile: settled.targetProfile })}</span>}
              {browserAction.billingMode && <span>{t("Billing: {billing}", { billing: browserAction.billingMode })}</span>}
              {browserAction.cliAuthState && <span>{t("CLI: {state}", { state: browserAction.cliAuthState })}</span>}
              {browserAction.sdkAuthState && <span>{t("SDK: {state}", { state: browserAction.sdkAuthState })}</span>}
              {browserAction.entitlementState && (
                <span>{t("Entitlement: {state}", { state: browserAction.entitlementState })}</span>
              )}
            </div>
            {browserAction.nextAction && (
              <p className="m-0 text-xs" style={{ color: "var(--ct-fg)" }}>
                {browserAction.nextAction}
              </p>
            )}
            {browserAction.recoveryAction && (
              <p className="m-0 text-xs" style={{ color: "var(--ct-warn)" }}>
                {browserAction.recoveryAction}
              </p>
            )}
            <div className="flex items-center gap-1.5">
              <BlockButton
                primary
                type="button"
                disabled={locked}
                onClick={() => {
                  void nativeBridge.openUrl(browserAction.url);
                }}
              >
                <ExternalLink size={12} aria-hidden="true" />
                Open sign-in page
              </BlockButton>
            </div>
          </div>
        )}
        {awaitingOwnerStart && (
          <div className="mt-2 flex flex-col gap-1.5 rounded-lg border border-[var(--ct-border)] px-2.5 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" style={MUTED}>
              <span>{t("Target: {machine}", { machine: settled.targetMachineName })}</span>
              {settled.consumer.type === "provider_login" && settled.consumer.account && (
                <span>{t("Account: {account}", { account: settled.consumer.account })}</span>
              )}
              {settled.targetProfile && <span>{t("Profile: {profile}", { profile: settled.targetProfile })}</span>}
            </div>
            <p className="m-0 text-xs" style={{ color: "var(--ct-fg)" }}>
              {t("Nothing has started on {machine} yet. Choose a sign-in method to start on {machine}, or refuse to leave its login state unchanged.", {
                machine: settled.targetMachineName,
              })}
            </p>
            {(settled.ownerStartMethods?.length ?? 0) > 0 && (
              <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
                <legend className="sr-only">{t("Sign-in method for {machine}", { machine: settled.targetMachineName })}</legend>
                {settled.ownerStartMethods!.map((method) => (
                  <label
                    key={method.id}
                    className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--ct-border)] px-2 py-0.5 text-[11px]"
                    style={{ color: method.paidBilling ? "var(--ct-warn)" : "var(--ct-fg)" }}
                  >
                    <input
                      type="radio"
                      name={`secure-input-method-${settled.requestId}`}
                      value={method.id}
                      checked={selectedStartMethodId === method.id}
                      disabled={locked || startingLogin}
                      onChange={() => setSelectedStartMethodId(method.id)}
                    />
                    <span>
                      {method.paidBilling ? t("{label} (API billing)", { label: method.label }) : method.label}
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            <div className="flex items-center justify-end gap-1.5">
              <BlockButton
                type="button"
                onClick={handleRefuse}
                disabled={locked || startingLogin}
                className="shrink-0"
              >
                Refuse
              </BlockButton>
              {onAuthorizeProviderLoginStart && (
                <BlockButton
                  primary
                  type="button"
                  disabled={locked || startingLogin || !selectedStartMethodId}
                  onClick={() => {
                    void handleAuthorizeProviderLoginStart();
                  }}
                  className="shrink-0"
                >
                  {startingLogin ? t("Starting…") : t("Authorize & start sign-in")}
                </BlockButton>
              )}
            </div>
          </div>
        )}
        {status === "pending" &&
          settled.consumer.type === "provider_login" &&
          !awaitingOwnerStart &&
          !browserAction &&
          onRefreshBrowserAction && (
            <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--ct-border)] px-2.5 py-1.5 text-[11px]">
              <span style={MUTED}>
                {t("Waiting for verified sign-in link from {machine}…", { machine: settled.targetMachineName })}
              </span>
              <BlockButton
                type="button"
                disabled={locked || refreshingAction}
                onClick={() => {
                  void handleRefreshBrowserAction();
                }}
              >
                {refreshingAction ? t("Checking…") : t("Check sign-in link")}
              </BlockButton>
            </div>
          )}
        {status === "pending" ? (
          awaitingOwnerStart ? null : acceptsCodeInput ? (
            <form onSubmit={handleSubmit} className="mt-2 flex flex-col gap-2">
              <div className="flex items-center gap-1.5">
                <input
                  ref={inputRef}
                  type="password"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  onKeyDown={handleFieldKeyDown}
                  placeholder={secureInputPlaceholder(settled)}
                  aria-label={title}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={locked}
                  className="ct-field min-w-0 flex-1"
                />
                <BlockButton onClick={handleRefuse} disabled={locked} className="shrink-0">
                  Refuse
                </BlockButton>
                <BlockButton
                  primary
                  type="submit"
                  disabled={locked || !value.trim()}
                  className="shrink-0"
                >
                  {secureInputActionLabel(settled)}
                </BlockButton>
              </div>
              {settled.consumer.type === "vault_slot" && settled.allowAgentAccessToggle === true && (
                <label
                  className="flex cursor-pointer items-center gap-2 text-xs select-none"
                  style={{ color: "var(--ct-fg)" }}
                >
                  <input
                    type="checkbox"
                    role="switch"
                    data-testid="secure-input-allow-agent-access"
                    checked={allowAgentAccess}
                    disabled={locked}
                    onChange={(e) => setAllowAgentAccess(e.target.checked)}
                  />
                  <span>
                    {settled.isRemote
                      ? t("Agents on {machine} can use this key", { machine: settled.targetMachineName })
                      : t("Agents on this computer can use this key")}
                  </span>
                </label>
              )}
            </form>
          ) : (
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <BlockButton onClick={handleRefuse} disabled={locked} className="shrink-0">
                Refuse
              </BlockButton>
            </div>
          )
        ) : (
          <p role="status" className="mt-2 flex h-7 items-center gap-1.5 text-xs" style={MUTED}>
            <MotionSpinner size={13} />
            {secureInputProgressLabel(settled)}
          </p>
        )}
        {errorLine}
        <p className="mt-1.5 text-[11px]" style={MUTED}>
          {secureInputAssurance(settled, allowAgentAccess)}
        </p>
      </div>
    </section>
  );
}
