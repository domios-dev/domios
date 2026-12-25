import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { MessageCircle } from "lucide-react";
import { connectStatus, needsTokenEntry, type BridgeConnectInfo, type BridgePhase } from "@codeterm/chat-ui";
import type { AppConfig } from "../../lib/types";
import { telegramConnectInfo } from "../../lib/messengers/telegramBridge";
import { telegramBridgeStore, useTelegramBridge, type TelegramBridgeStore } from "../../lib/messengers/telegramBridgeStore";
import { Button } from "../shared/Button";
import { FormRow } from "../shared/FormRow";
import { UI_INPUT } from "../shared/design";
import { RemoteLocalOnlyNotice, SettingsCard, SettingsPill } from "./shared";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { t } from "../../i18n";

export function parseAllowedUsers(text: string): string[] {
  return text.split(",").map((value) => value.trim()).filter(Boolean);
}

const PILL_TONE: Record<BridgePhase, "green" | "accent" | "amber" | "muted"> = {
  connected: "green",
  connecting: "accent",
  failing: "amber",
  disconnected: "muted",
};

export function MessengersCard({
  config,
  onUpdate,
  store = telegramBridgeStore,
}: {
  config: AppConfig;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
  store?: TelegramBridgeStore;
}) {
  const remoteTarget = useSettingsRemoteTarget();
  const usersId = useId();
  const configuredUsers = (config.integrations?.telegram_allowed_users ?? []).join(", ");
  const [allowedUsersText, setAllowedUsersText] = useState(configuredUsers);

  useEffect(() => {
    setAllowedUsersText(configuredUsers);
  }, [configuredUsers]);

  const allowedUsersInput = (
    <FormRow label={t("Allowed user IDs")} htmlFor={usersId} hint={t("Comma-separated numeric Telegram user IDs. Only listed IDs can message the bot.")}>
      <input
        id={usersId}
        type="text"
        data-testid="settings-telegram-allowed-users"
        value={allowedUsersText}
        onChange={(event) => {
          setAllowedUsersText(event.target.value);
          onUpdate("integrations", { telegram_allowed_users: parseAllowedUsers(event.target.value) });
        }}
        placeholder="123456789, 987654321"
        className={UI_INPUT.fullMono}
      />
    </FormRow>
  );

  if (remoteTarget) {
    return (
      <SettingsCard
        icon={<MessageCircle size={16} />}
        title={t("Messengers")}
        description={t("Talk to your General Agent from a chat app. Replies go back to the chat you wrote from.")}
      >
        <RemoteLocalOnlyNotice machineName={remoteTarget.name} subject={t("Telegram bridge connection and bot token")} />
        {allowedUsersInput}
      </SettingsCard>
    );
  }

  return <LocalMessengersCard store={store}>{allowedUsersInput}</LocalMessengersCard>;
}

function LocalMessengersCard({
  store,
  children,
}: {
  store: TelegramBridgeStore;
  children: React.ReactNode;
}) {
  const snapshot = useTelegramBridge(store);
  const bridge = snapshot.kind === "ready" ? telegramConnectInfo(snapshot.raw) : null;

  return (
    <SettingsCard
      icon={<MessageCircle size={16} />}
      title={t("Messengers")}
      headerRight={bridge ? <span role="status"><SettingsPill tone={PILL_TONE[bridge.phase]}>{t("Telegram: {status}", { status: t(connectStatus(bridge.phase).label.toLowerCase()) })}</SettingsPill></span> : undefined}
      description={t("Talk to your General Agent from a chat app. Replies go back to the chat you wrote from.")}
    >
      {snapshot.kind === "loading" && <p className="m-0 text-xs text-[var(--ct-muted-fg)]">Checking the Telegram bridge…</p>}
      {snapshot.kind === "unavailable" && <p role="status" className="m-0 text-xs text-[var(--ct-muted-fg)]">Telegram status is unavailable.</p>}
      {bridge && <TelegramConnection bridge={bridge} store={store} />}
      {children}
    </SettingsCard>
  );
}

type Outcome = { kind: "idle" } | { kind: "busy" } | { kind: "failed"; message: string };

function TelegramConnection({ bridge, store }: { bridge: BridgeConnectInfo; store: TelegramBridgeStore }) {
  const tokenId = useId();
  const token = useRef<HTMLInputElement>(null);
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: "idle" });
  const busy = outcome.kind === "busy";
  const entering = needsTokenEntry(bridge, replacing);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setOutcome({ kind: "busy" });
    try {
      await action();
      setOutcome({ kind: "idle" });
      setReplacing(false);
      setConfirming(false);
    } catch (error) {
      setOutcome({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
    }
  };
  const connect = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = entering ? token.current?.value ?? "" : undefined;
    if (token.current) token.current.value = "";
    void run(() => store.connect(value));
  };

  return (
    <div className="space-y-2" data-testid="settings-telegram-connection" data-phase={bridge.phase}>
      {bridge.phase === "disconnected" ? (
        <form onSubmit={connect} className="space-y-2">
          {entering ? (
            <FormRow label={bridge.method.label} htmlFor={tokenId} hint={bridge.method.help}>
              <input
                id={tokenId}
                ref={token}
                type="password"
                autoComplete="off"
                spellCheck={false}
                required
                data-testid="settings-telegram-token"
                placeholder={bridge.method.placeholder}
                className={UI_INPUT.fullMono}
              />
            </FormRow>
          ) : (
            <p className="m-0 text-xs text-[var(--ct-muted-fg)]">A bot token is saved on this machine.</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" size="sm" className="text-xs" disabled={busy} data-testid="settings-telegram-connect">
              {busy ? t("Connecting…") : t("Connect Telegram")}
            </Button>
            {bridge.tokenStored && (
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setReplacing((open) => !open)}>
                {replacing ? t("Keep saved token") : t("Use a different token")}
              </Button>
            )}
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="min-w-0 flex-1 text-[var(--ct-fg)]">
            {bridge.phase === "connected" && (bridge.identity ? t("Connected as {identity}.", { identity: bridge.identity }) : t("Connected."))}
            {bridge.phase === "connecting" && t("Starting. Waiting for Telegram to answer.")}
          </div>
          {confirming ? (
            <>
              <span className="text-[var(--ct-muted-fg)]">Your General Agent stops answering in Telegram. The token stays saved.</span>
              <Button type="button" variant="danger" size="sm" disabled={busy} data-testid="settings-telegram-disconnect-confirm" onClick={() => void run(() => store.disconnect())}>
                Disconnect
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
            </>
          ) : (
            <Button type="button" variant="ghost" size="sm" disabled={busy} data-testid="settings-telegram-disconnect" onClick={() => setConfirming(true)}>
              Disconnect
            </Button>
          )}
        </div>
      )}
      <div aria-live="polite" className="empty:hidden text-xs">
        {outcome.kind === "failed" && <InlineErrorNotice error={outcome.message} operation="connecting Telegram" blocking />}
      </div>
    </div>
  );
}
