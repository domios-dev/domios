import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke, listen } from "../../lib/bridge";
import { KeyRound, LogIn, FlaskConical, Settings2, Clock, RefreshCw } from "lucide-react";
import { BusySpinner } from "../shared/BusyState";
import type { AppConfig, SecretsConfig } from "../../lib/types";
import { useMultiplexer, useMuxState } from "../../store/multiplexer/hooks";
import { setPendingCommand } from "../../lib/pendingCommands";
import { localFetch, daemonAuthToken, daemonHttpBase } from "../../lib/webApi";
import { RemoteLocalOnlyNotice, SettingsCard, SettingsPill } from "./shared";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { UI_BUTTON, UI_INPUT, UI_TEXT } from "../shared/design";

type SecretsBackend = "local" | "bitwarden" | "mock";

interface SecretsStatus {
  backend: string;
  configured_backend?: string;
  fallback_active?: boolean;
  fallback_reason?: string | null;
  status: {
    status: "logged_out" | "locked" | "unlocked" | "unavailable";
    user?: string | null;
    transient?: boolean;
    endpoint?: string | null;
    reason?: string;
  };
  auto_unlock_capable?: boolean;
  master_password_saved?: boolean;
}

interface SecretListItem {
  item_id: string;
  name: string;
  folder?: string | null;
  organization?: string | null;
  collection?: string | null;
  last_modified?: number | null;
  owner?: "user" | "system";
  agent_usable?: boolean;
  always_owner_only?: boolean;
}

export function SecretsTab(props: {
  config: AppConfig;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
  onCloseSettings?: () => void;
}) {
  const remoteTarget = useSettingsRemoteTarget();
  if (remoteTarget) {
    return (
      <div className="flex flex-col gap-5" data-testid="settings-secrets-tab">
        <SettingsCard
          icon={<KeyRound size={16} />}
          title="Secret store"
          description={
            <>
              Pluggable backend for the <code className="font-mono">codeterm mem secret</code> command family.
              Secrets do not cross the mesh — only the local machine's vault is reachable.
            </>
          }
        >
          <RemoteLocalOnlyNotice machineName={remoteTarget.name} subject="The secret store" />
        </SettingsCard>
      </div>
    );
  }
  return <LocalSecretsTab {...props} />;
}

function LocalSecretsTab({
  config,
  onUpdate,
  onCloseSettings,
}: {
  config: AppConfig;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
  onCloseSettings?: () => void;
}) {
  const api = config.api;
  const apiBase = api ? daemonHttpBase(api) : "";
  const authToken = daemonAuthToken(api);
  const apiHeaders: HeadersInit = authToken
    ? { Authorization: `Bearer ${authToken}` }
    : {};
  const jsonHeaders: HeadersInit = { "Content-Type": "application/json", ...apiHeaders };

  const muxState = useMuxState();
  const { selectTabByTab } = useMultiplexer();
  const installBitwardenCli = useCallback(async () => {
    const platform = navigator.platform.toLowerCase();
    const cmd = platform.includes("mac")
      ? "brew install bitwarden-cli"
      : platform.includes("win")
        ? "scoop install bitwarden-cli"
        : "npm i -g @bitwarden/cli";

    const ws =
      muxState.workspaces.find((w) => w.id === muxState.active_workspace_id) ||
      muxState.workspaces[0];
    if (!ws) return;
    try {
      const tabInfo = await invoke<{ id: string; title: string; tab_id: string }>(
        "mux_create_tab",
        { workspaceId: ws.id, activate: true },
      );
      setPendingCommand(tabInfo.tab_id, cmd);
      await selectTabByTab(ws.id, tabInfo.id);
      // Tell the host UI to switch back to the workspace view (away from Settings) so the user sees the install running.
      onCloseSettings?.();
    } catch (e) {
      console.error("Failed to spawn install tab:", e);
    }
  }, [muxState, onCloseSettings, selectTabByTab]);

  const cfg = config.integrations?.secrets ?? {
    backend: "local",
    default_organization: "",
    default_collection: "",
    bitwarden: { server_url: "https://vault.bitwarden.com" },
  };
  const backend = (cfg.backend || "local") as SecretsBackend;
  const bitwardenServerUrl =
    (cfg as { bitwarden?: { server_url?: string } }).bitwarden?.server_url ||
    "https://vault.bitwarden.com";

  const [status, setStatus] = useState<SecretsStatus | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [items, setItems] = useState<SecretListItem[]>([]);
  const [orgs, setOrgs] = useState<{ id: string; name: string }[]>([]);
  const [colls, setColls] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [togglingItems, setTogglingItems] = useState<Record<string, boolean>>({});
  const [activeTab, setActiveTab] = useState<"password" | "apikey">("password");
  const [serverUrlInput, setServerUrlInput] = useState(bitwardenServerUrl);

  // Login form state — never persisted in component state past submission.
  const [email, setEmail] = useState("");
  const [masterPassword, setMasterPassword] = useState("");
  const [twoFactor, setTwoFactor] = useState("");
  const [apiClientId, setApiClientId] = useState("");
  const [apiClientSecret, setApiClientSecret] = useState("");

  const refreshStatus = useCallback(async () => {
    if (!apiBase) return;
    setStatusBusy(true);
    try {
      const r = await localFetch(`/api/secrets/status`, { headers: apiHeaders });
      if (r.ok) setStatus(await r.json());
    } catch (e) {
      console.warn("secrets status failed:", e);
    } finally {
      setStatusBusy(false);
    }
  }, [apiBase]);

  const refreshItems = useCallback(async () => {
    if (!apiBase) return;
    try {
      const r = await localFetch(`/api/secrets/items?sort=recent&limit=25`, { headers: apiHeaders });
      if (r.ok) {
        const d = await r.json();
        setItems(d.items ?? []);
      } else {
        setItems([]);
      }
    } catch {
      setItems([]);
    }
  }, [apiBase]);

  const toggleItemAgentAccess = useCallback(
    async (item: SecretListItem, nextUsable: boolean) => {
      if (!apiBase) return;
      setError(null);
      setTogglingItems((prev) => ({ ...prev, [item.item_id]: true }));
      try {
        const r = await localFetch(
          `/api/secrets/items/${encodeURIComponent(item.name)}/agent-access`,
          {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ agent_usable: nextUsable }),
          },
        );
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          setError(d?.error?.message || `Could not update agent access (HTTP ${r.status})`);
          return;
        }
        const d = await r.json();
        setItems((prev) =>
          prev.map((entry) =>
            entry.item_id === item.item_id
              ? { ...entry, agent_usable: Boolean(d.agent_usable) }
              : entry,
          ),
        );
      } catch (e) {
        setError(String(e));
      } finally {
        setTogglingItems((prev) => {
          const next = { ...prev };
          delete next[item.item_id];
          return next;
        });
      }
    },
    [apiBase, jsonHeaders],
  );

  const refreshOrgs = useCallback(async () => {
    if (!apiBase) return;
    try {
      const r = await localFetch(`/api/secrets/organizations`, { headers: apiHeaders });
      if (r.ok) {
        const d = await r.json();
        setOrgs(d.organizations ?? []);
      }
    } catch {
    }
  }, [apiBase]);

  const refreshColls = useCallback(
    async (orgId: string) => {
      if (!apiBase) return;
      const url = orgId
        ? `/api/secrets/collections?organization=${encodeURIComponent(orgId)}`
        : `/api/secrets/collections`;
      try {
        const r = await localFetch(url, { headers: apiHeaders });
        if (r.ok) {
          const d = await r.json();
          setColls(d.collections ?? []);
        }
      } catch {
      }
    },
    [apiBase],
  );

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus, backend]);

  useEffect(() => {
    setServerUrlInput(bitwardenServerUrl);
  }, [bitwardenServerUrl]);

  useEffect(() => {
    if (status?.status?.status === "unlocked") {
      refreshItems();
      refreshOrgs();
      refreshColls(cfg.default_organization);
    } else {
      setItems([]);
      setOrgs([]);
      setColls([]);
    }
  }, [status?.status?.status, refreshItems, refreshOrgs, refreshColls, cfg.default_organization]);

  useEffect(() => {
    if (status?.status?.status !== "unlocked") return;
    let active = true;
    let unlistenSecrets: (() => void) | null = null;
    void listen<Record<string, never>>("secrets-changed", () => {
      if (active) void refreshItems();
    })
      .then((fn) => {
        if (active) unlistenSecrets = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlistenSecrets?.();
    };
  }, [status?.status?.status, refreshItems]);

  // so we cannot accidentally drop a field (we hit that bug twice).
  const patchSecrets = useCallback(
    (patch: Partial<SecretsConfig>) => {
      const merged: SecretsConfig = {
        backend: cfg.backend,
        default_organization: cfg.default_organization,
        default_collection: cfg.default_collection,
        bitwarden: cfg.bitwarden ?? { server_url: bitwardenServerUrl },
        ...patch,
      };
      onUpdate("integrations", { secrets: merged });
    },
    [
      onUpdate,
      cfg.backend,
      cfg.default_organization,
      cfg.default_collection,
      cfg.bitwarden,
      bitwardenServerUrl,
    ],
  );

  const setBackend = useCallback(
    async (next: SecretsBackend) => {
      setError(null);
      patchSecrets({ backend: next });
      // Drop stale UI state from the previous backend before the swap.
      setItems([]);
      setOrgs([]);
      setColls([]);
      setStatus(null);
      try {
        const r = await localFetch(`/api/secrets/backend`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            backend: next,
            bitwarden_server_url: next === "bitwarden" ? bitwardenServerUrl : undefined,
          }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          setError(d?.error?.message || `switch failed (HTTP ${r.status})`);
          return;
        }
        const d = await r.json();
        setStatus({
          backend: d.backend,
          configured_backend: d.configured_backend,
          fallback_active: d.fallback_active,
          fallback_reason: d.fallback_reason,
          status: d.status,
        });
      } catch (e) {
        setError(String(e));
      }
    },
    [apiBase, jsonHeaders, patchSecrets, bitwardenServerUrl],
  );

  const saveServerUrl = useCallback(async () => {
    setError(null);
    const url = serverUrlInput.trim();
    if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) {
      setError("Server URL must start with http:// or https://");
      return;
    }
    patchSecrets({
      bitwarden: { ...(cfg.bitwarden ?? { server_url: bitwardenServerUrl }), server_url: url },
    });
    try {
      const r = await localFetch(`/api/secrets/backend`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ backend: "bitwarden", bitwarden_server_url: url }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        setError(d?.error?.message || `apply failed (HTTP ${r.status})`);
        return;
      }
      const d = await r.json();
      setStatus({
        backend: d.backend,
        configured_backend: d.configured_backend,
        fallback_active: d.fallback_active,
        fallback_reason: d.fallback_reason,
        status: d.status,
      });
    } catch (e) {
      setError(String(e));
    }
  }, [apiBase, jsonHeaders, patchSecrets, cfg.bitwarden, serverUrlInput, bitwardenServerUrl]);

  const setDefaultOrg = useCallback(
    (orgId: string) => {
      patchSecrets({ default_organization: orgId, default_collection: "" });
    },
    [patchSecrets],
  );

  const setDefaultColl = useCallback(
    (collId: string) => {
      patchSecrets({ default_collection: collId });
    },
    [patchSecrets],
  );

  // Ordinary sign-in never persists; only the explicit "remember" form consents.
  const unlockWithPassword = useCallback(
    async (e: React.FormEvent, persistForAutoUnlock: boolean) => {
      e.preventDefault();
      setError(null);
      try {
        const r = await localFetch(`/api/secrets/unlock`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            master_password: masterPassword,
            email: email || undefined,
            two_factor_token: twoFactor || undefined,
            persist_for_auto_unlock: persistForAutoUnlock,
          }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          setError(d?.error?.message || `unlock failed (HTTP ${r.status})`);
          return;
        }
        // Wipe form state — password lifetime ends here.
        setMasterPassword("");
        setTwoFactor("");
        await refreshStatus();
      } catch (err) {
        setError(String(err));
      }
    },
    [apiBase, jsonHeaders, masterPassword, email, twoFactor, refreshStatus],
  );

  const submitPasswordLogin = useCallback(
    (e: React.FormEvent) => unlockWithPassword(e, false),
    [unlockWithPassword],
  );

  const submitArmAutoUnlock = useCallback(
    (e: React.FormEvent) => unlockWithPassword(e, true),
    [unlockWithPassword],
  );

  const submitApiKeyLogin = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setError(null);
      try {
        const r = await localFetch(`/api/secrets/unlock`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            master_password: masterPassword,
            api_key_client_id: apiClientId,
            api_key_client_secret: apiClientSecret,
            persist_for_auto_unlock: false,
          }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          setError(d?.error?.message || `unlock failed (HTTP ${r.status})`);
          return;
        }
        setMasterPassword("");
        setApiClientSecret("");
        await refreshStatus();
      } catch (err) {
        setError(String(err));
      }
    },
    [apiBase, jsonHeaders, masterPassword, apiClientId, apiClientSecret, refreshStatus],
  );

  const logout = useCallback(async () => {
    if (!confirm("Sign out? This deletes the saved master password and session token.")) return;
    setError(null);
    await localFetch(`/api/secrets/logout`, { method: "POST", headers: jsonHeaders, body: "{}" });
    await refreshStatus();
  }, [apiBase, jsonHeaders, refreshStatus]);

  const activeBackend = status?.backend ?? backend;
  const fallbackActive = Boolean(
    status &&
      (status.fallback_active ?? (status.backend && status.backend !== backend)),
  );
  const configuredBackend = status?.configured_backend ?? backend;

  const statusBadge = useMemo(() => {
    if (!status) return null;
    if (fallbackActive) {
      return <SettingsPill tone="amber">{activeBackend} active (fallback)</SettingsPill>;
    }
    const s = status.status;
    if (s.status === "unavailable") return <SettingsPill tone="red">unavailable</SettingsPill>;
    if (s.status === "logged_out") return <SettingsPill tone="muted">logged out</SettingsPill>;
    // Locked + Unlocked are both "signed in" — daemon JIT-unlocks transparently.
    return (
      <SettingsPill tone="green">
        logged in{s.user ? ` as ${s.user}` : ""}
      </SettingsPill>
    );
  }, [status, fallbackActive, activeBackend]);

  const inputClass = `${UI_INPUT.full} text-xs`;
  const statusBtnClass = `${UI_BUTTON.ghost} ${UI_BUTTON.compact} text-[10px]`;
  const applyBtnClass = `${UI_BUTTON.ghost} ${UI_BUTTON.compact}`;
  const primaryBtnClass = `${UI_BUTTON.primary} ${UI_BUTTON.compact} text-[10px]`;
  const dangerBtnClass = `${UI_BUTTON.base} ${UI_BUTTON.compact} border border-[var(--ct-red)]/40 text-[var(--ct-red)] hover:bg-[var(--ct-red)]/10`;
  const sectionLabelClass = UI_TEXT.sectionTitle;

  return (
    <div className="flex flex-col gap-5" data-testid="settings-secrets-tab">
      <SettingsCard
        icon={<KeyRound size={16} />}
        title="Secret store"
        headerRight={
          <div className="flex items-center gap-2">
            {statusBadge}
            <button
              data-testid="settings-secrets-refresh-status"
              onClick={refreshStatus}
              disabled={statusBusy}
              className={`${statusBtnClass} gap-1 disabled:opacity-50`}
            >
              <BusySpinner icon={RefreshCw} size={11} spinning={statusBusy} />
              Refresh
            </button>
          </div>
        }
        description={
          <>
            Pluggable backend for the <code className="font-mono">codeterm mem secret</code> command family.
            Secrets do not cross the mesh — only the local machine's vault is reachable.
          </>
        }
      >
        <div className="space-y-1">
          <div className={sectionLabelClass}>Backend</div>
          <select
            aria-label="Backend"
            data-testid="settings-secrets-backend-select"
            value={backend}
            onChange={(e) => void setBackend(e.target.value as SecretsBackend)}
            className={inputClass}
          >
            <option value="local">Local secret storage</option>
            <option value="bitwarden">Bitwarden</option>
            <option value="mock">Mock (testing only)</option>
          </select>
          <div className="text-[10px] text-[var(--ct-muted-fg)]">
            {backend === "local"
              ? "Stored in the local .secrets file with owner-only access. Plaintext, not encrypted. Offline, no external service."
              : backend === "bitwarden"
                ? "Vault accessed via the bw CLI. Supports vault.bitwarden.com and self-hosted Vaultwarden."
                : "In-memory only. Data is wiped on daemon restart — for tests and local dev."}
          </div>
          {fallbackActive && (
            <div
              role="status"
              data-testid="settings-secrets-fallback-notice"
              className="mt-2 text-[11px] rounded border border-[var(--ct-yellow)]/40 bg-[var(--ct-surface)] p-3 text-[var(--ct-fg)] space-y-1"
            >
              <div className="font-medium text-[var(--ct-yellow)]">
                Local secret storage is active ({configuredBackend} unavailable)
              </div>
              <div className="text-[var(--ct-muted-fg)]">
                {status?.fallback_reason ||
                  `Configured backend "${configuredBackend}" is not loaded. Install or update a compatible plugin to activate it automatically.`}
              </div>
            </div>
          )}
        </div>

        {backend === "bitwarden" && (
          <div className="space-y-1">
            <div className={sectionLabelClass}>
              Server URL
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                data-testid="settings-secrets-server-url"
                value={serverUrlInput}
                onChange={(e) => setServerUrlInput(e.target.value)}
                placeholder="https://vault.bitwarden.com"
                className={inputClass}
                spellCheck={false}
              />
              <button
                data-testid="settings-secrets-apply-server-url"
                onClick={() => void saveServerUrl()}
                disabled={serverUrlInput.trim() === bitwardenServerUrl}
                className={`${applyBtnClass} disabled:opacity-40 disabled:cursor-not-allowed`}
              >
                Apply
              </button>
            </div>
            <div className="text-[10px] text-[var(--ct-muted-fg)]">
              Self-hosted Vaultwarden? Point to{" "}
              <code className="font-mono">https://your-host.example</code>. Changing the URL forces a re-login.
            </div>
          </div>
        )}

        {/* Auto-unlock is offered by declaration, not by which backend is active. */}
        {status?.auto_unlock_capable &&
          (status?.status?.status === "unlocked" || status?.status?.status === "locked") && (
            status?.master_password_saved ? (
              <div className="text-[11px] text-[var(--ct-green)] pt-1">
                ✓ Auto-unlock armed — the backend restores its own session without a prompt.
              </div>
            ) : (
              <div className="pt-1 space-y-1">
                <div className="text-[11px] text-[var(--ct-yellow)]">
                  ⚠ Auto-unlock not armed — a manual unlock is required after the session expires.
                </div>
                <form onSubmit={submitArmAutoUnlock} className="flex gap-2">
                  <input
                    type="password"
                    data-testid="settings-secrets-save-master-password"
                    placeholder="master password"
                    autoComplete="current-password"
                    value={masterPassword}
                    onChange={(e) => setMasterPassword(e.target.value)}
                    className={inputClass}
                    required
                  />
                  <button
                    type="submit"
                    data-testid="settings-secrets-save-master-password-submit"
                    className={`${primaryBtnClass} whitespace-nowrap`}
                  >
                    Unlock and remember
                  </button>
                </form>
                <div className="text-[10px] text-[var(--ct-muted-fg)]">
                  The vault must accept the password first; the backend then keeps it in its own
                  protected bucket. Domios writes no separate credential file.
                </div>
              </div>
            )
          )}

        {activeBackend === "bitwarden" && status?.status?.status === "locked" && (
          <div className="flex items-center gap-2 pt-1">
            <button
              data-testid="settings-secrets-sign-out"
              onClick={logout}
              className={dangerBtnClass}
            >
              Sign out
            </button>
            <span className="text-[10px] text-[var(--ct-muted-fg)]">
              Clears saved master password and session token.
            </span>
          </div>
        )}

        {status?.status?.status === "unavailable" && (
          <div className="text-[11px] rounded border border-[var(--ct-border)] bg-[var(--ct-surface)] p-3 text-[var(--ct-red)] space-y-2">
            <div>
              <div className="font-medium mb-1">Backend unavailable</div>
              <InlineErrorNotice error={status.status.reason} operation="opening the secret store" />
            </div>
            {backend === "bitwarden" && (
              <div className="flex items-center gap-2 pt-1">
                <button
                  data-testid="settings-secrets-install-bitwarden-cli"
                  onClick={() => void installBitwardenCli()}
                  className={`${primaryBtnClass} font-medium`}
                >
                  Install Bitwarden CLI
                </button>
                <span className="text-[10px] text-[var(--ct-muted-fg)]">
                  Opens a new tab and runs the right install command for your platform.
                </span>
              </div>
            )}
          </div>
        )}

        {error && (
          <div data-testid="settings-secrets-error"><InlineErrorNotice error={error} operation="opening the secret store" blocking /></div>
        )}
      </SettingsCard>

      {status?.status?.status === "logged_out" && activeBackend === "bitwarden" && (
        <SettingsCard icon={<LogIn size={16} />} title="Sign in to Bitwarden">
          <div className="flex gap-1 text-[11px]">
            <button
              data-testid="settings-secrets-login-password-tab"
              onClick={() => setActiveTab("password")}
              className={`${UI_BUTTON.compact} border ${
                activeTab === "password" ? UI_BUTTON.primary : UI_BUTTON.ghost
              }`}
            >
              Password
            </button>
            <button
              data-testid="settings-secrets-login-apikey-tab"
              onClick={() => setActiveTab("apikey")}
              className={`${UI_BUTTON.compact} border ${
                activeTab === "apikey" ? UI_BUTTON.primary : UI_BUTTON.ghost
              }`}
            >
              API key
            </button>
          </div>
          {activeTab === "password" ? (
            <form onSubmit={submitPasswordLogin} className="space-y-2">
              <input
                type="email"
                data-testid="settings-secrets-email"
                placeholder="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={inputClass}
                required
              />
              <input
                type="password"
                data-testid="settings-secrets-master-password"
                placeholder="master password (never persisted)"
                autoComplete="current-password"
                value={masterPassword}
                onChange={(e) => setMasterPassword(e.target.value)}
                className={inputClass}
                required
              />
              <input
                type="text"
                data-testid="settings-secrets-two-factor"
                placeholder="2FA code (optional)"
                value={twoFactor}
                onChange={(e) => setTwoFactor(e.target.value)}
                className={inputClass}
              />
              <button
                type="submit"
                data-testid="settings-secrets-login-submit"
                className={primaryBtnClass}
              >
                Sign in
              </button>
            </form>
          ) : (
            <form onSubmit={submitApiKeyLogin} className="space-y-2">
              <div className="text-[10px] text-[var(--ct-muted-fg)]">
                Create a personal API key at vault.bitwarden.com → Security → Keys.
              </div>
              <input
                type="text"
                data-testid="settings-secrets-api-client-id"
                placeholder="client_id"
                value={apiClientId}
                onChange={(e) => setApiClientId(e.target.value)}
                className={inputClass}
                required
              />
              <input
                type="password"
                data-testid="settings-secrets-api-client-secret"
                placeholder="client_secret"
                value={apiClientSecret}
                onChange={(e) => setApiClientSecret(e.target.value)}
                className={inputClass}
                required
              />
              <input
                type="password"
                data-testid="settings-secrets-api-master-password"
                placeholder="master password (still required to unlock)"
                autoComplete="current-password"
                value={masterPassword}
                onChange={(e) => setMasterPassword(e.target.value)}
                className={inputClass}
                required
              />
              <button
                type="submit"
                data-testid="settings-secrets-api-login-submit"
                className={primaryBtnClass}
              >
                Sign in with API key
              </button>
            </form>
          )}
        </SettingsCard>
      )}

      {backend === "mock" && status?.status?.status !== "unlocked" && (
        <SettingsCard
          icon={<FlaskConical size={16} />}
          title="Mock backend (testing only)"
          description={
            <>
              In-memory store, no auth. Anything you "save" lives until the daemon restarts. Use{" "}
              <strong>Local secret storage</strong> for real secrets.
            </>
          }
        >
          <button
            data-testid="settings-secrets-activate-mock"
            onClick={() => {
              setMasterPassword("dev-only");
              submitPasswordLogin(new Event("submit") as unknown as React.FormEvent);
            }}
            className={primaryBtnClass}
          >
            Activate mock store
          </button>
        </SettingsCard>
      )}

      {status?.status?.status === "unlocked" && (
        <>
          <SettingsCard
            icon={<Settings2 size={16} />}
            title={activeBackend === "bitwarden" ? "Default scope" : "Connected"}
            headerRight={
              status.status.endpoint ? (
                <span className="text-[10px] font-mono text-[var(--ct-muted-fg)]">
                  {status.status.endpoint}
                </span>
              ) : undefined
            }
            description={
              activeBackend === "bitwarden" ? (
                <>
                  Where new secrets land when no <code className="font-mono">--org</code> /{" "}
                  <code className="font-mono">--collection</code> is given.
                </>
              ) : undefined
            }
          >
            {activeBackend === "bitwarden" && (
              <>
                <div className="space-y-1">
                  <div className={sectionLabelClass}>Organization</div>
                  <select
                    data-testid="settings-secrets-default-org"
                    value={cfg.default_organization}
                    onChange={(e) => setDefaultOrg(e.target.value)}
                    className={inputClass}
                  >
                    <option value="">Personal vault</option>
                    {orgs.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <div className={sectionLabelClass}>Collection</div>
                  <select
                    data-testid="settings-secrets-default-collection"
                    value={cfg.default_collection}
                    onChange={(e) => setDefaultColl(e.target.value)}
                    className={inputClass}
                    disabled={!colls.length}
                  >
                    <option value="">(none)</option>
                    {colls.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
            <div className="flex gap-2 pt-1">
              <button
                data-testid="settings-secrets-unlocked-sign-out"
                onClick={logout}
                className={dangerBtnClass}
              >
                Sign out
              </button>
            </div>
          </SettingsCard>

          <SettingsCard
            icon={<Clock size={16} />}
            title="Recently saved"
            headerRight={
              <button
                data-testid="settings-secrets-refresh-items"
                onClick={refreshItems}
                className={`${statusBtnClass} gap-1`}
              >
                <RefreshCw size={11} />
                Refresh
              </button>
            }
          >
            {items.length === 0 ? (
              <div className="text-[11px] text-[var(--ct-muted-fg)]">
                No secrets saved yet. Use{" "}
                <code className="font-mono text-[var(--ct-fg)]">codeterm mem secret save --name X</code>{" "}
                from any tab.
              </div>
            ) : (
              <div className="space-y-2">
                {items.map((it) => {
                  const hideSwitch = it.agent_usable === undefined || it.always_owner_only === true || it.owner === "system";
                  const agentUsable = it.always_owner_only !== true && it.agent_usable !== false;
                  const busy = Boolean(togglingItems[it.item_id]);
                  return (
                    <div
                      key={it.item_id}
                      className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                      data-testid="settings-secrets-item"
                      data-secret-item-id={it.item_id}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="font-mono text-[var(--ct-fg)] truncate">{it.name}</span>
                        {it.always_owner_only ? (
                          <SettingsPill tone="muted">Domios only</SettingsPill>
                        ) : !agentUsable ? (
                          <SettingsPill tone="amber">Agents cannot use</SettingsPill>
                        ) : it.owner === "system" ? (
                          <SettingsPill tone="muted">System</SettingsPill>
                        ) : null}
                        {(it.folder || it.organization) && (
                          <span className="font-mono text-[10px] text-[var(--ct-muted)] truncate">
                            {it.folder ? `folder:${it.folder.slice(0, 8)} ` : ""}
                            {it.organization ? `org:${it.organization.slice(0, 8)}` : ""}
                          </span>
                        )}
                      </div>
                      {!hideSwitch && (
                        <label
                          className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--ct-muted-fg)] select-none"
                          title="Agents on this computer can use this key"
                        >
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label={`Agents on this computer can use ${it.name}`}
                            data-testid={`settings-secrets-agent-access-${it.name}`}
                            checked={agentUsable}
                            disabled={busy}
                            onChange={(e) => void toggleItemAgentAccess(it, e.target.checked)}
                          />
                          <span>Agents on this computer can use this key</span>
                        </label>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </SettingsCard>
        </>
      )}
    </div>
  );
}
