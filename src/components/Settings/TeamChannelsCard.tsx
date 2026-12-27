import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Layers, RefreshCw, Trash2 } from "lucide-react";
import { DeferredLoader } from "@codeterm/chat-ui/DeferredLoader";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { teamTemplatesTransport } from "../../lib/transport/orchestrationRuntime";
import { createTeamTemplatesTransport, type TeamChannelAction, type TeamChannelRow, type TeamTemplatesTransport } from "../../lib/transport/teamTemplates";
import { channelRefusalText, channelStatusLine, publishTeamChannels, teamChannelView, useTeamChannels, type TeamChannelView } from "../../lib/teamTemplates/teamChannels";
import { ChannelAddForm, ChannelName } from "../Channels/ChannelParts";
import { channelFormIssue, type ChannelFormField, type ChannelFormInput } from "../Channels/channelForm";
import { Button } from "../shared/Button";
import { BusySpinner, BusyState } from "../shared/BusyState";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { SettingsCard } from "./shared";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { t, tp } from "../../i18n";

const MUTED = "text-[11px] text-[var(--ct-muted-fg)]";

function ChannelRow({ view, busy, onRefresh, onRemove }: {
  view: TeamChannelView;
  busy: string | null;
  onRefresh: () => void;
  onRemove: () => void;
}) {
  const nameId = useId();
  const skippedId = useId();
  const [showSkipped, setShowSkipped] = useState(false);
  const refreshing = busy === `refresh:${view.name}`;
  const skipped = view.skipped.length;
  return (
    <li aria-labelledby={nameId} data-testid="team-channel-row" data-channel-name={view.name}
      className="flex flex-col gap-1.5 border-b border-[var(--ct-border)] px-3 py-2.5 last:border-b-0">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="min-w-0 flex-1">
          <ChannelName id={nameId} label={view.label} official={view.official} />
          {!view.official && <div className={`${MUTED} mt-0.5 truncate`} title={view.url}>{view.url}</div>}
          <div className={`${MUTED} mt-0.5 break-words`} title={view.refresh.kind === "bundled" ? view.refresh.reason : undefined}>{channelStatusLine(view)}</div>
          {view.refresh.kind === "failed" && (
            <div className="mt-0.5 truncate text-[11px] text-[var(--ct-err)]" title={view.refresh.reason}>Last refresh failed</div>
          )}
        </div>
        {skipped > 0 && (
          <button type="button" aria-expanded={showSkipped} aria-controls={skippedId} onClick={() => setShowSkipped((open) => !open)}
            className={`${MUTED} shrink-0 rounded px-1 outline-none hover:text-[var(--ct-fg)] focus-visible:ring-1 focus-visible:ring-[var(--ct-accent)]`}>
            {tp("{count} skipped", "{count} skipped", skipped)}
          </button>
        )}
        <Button variant="icon" aria-label={t("Refresh {label}", { label: view.label })} title="Refresh" disabled={busy !== null} onClick={onRefresh}>
          <BusySpinner icon={RefreshCw} size={13} spinning={refreshing} />
        </Button>
        {view.removable && (
          <Button variant="icon" aria-label={t("Remove {label}", { label: view.label })} title="Remove" disabled={busy !== null} onClick={onRemove}>
            <Trash2 size={13} aria-hidden="true" />
          </Button>
        )}
      </div>
      {skipped > 0 && showSkipped && (
        <ul id={skippedId} aria-label={t("Teams {label} skipped", { label: view.label })} className="m-0 flex list-none flex-col gap-1 p-0">
          {view.skipped.map((entry, index) => (
            // The plain words name the item; the host's raw, possibly OS-localized detail stays a tooltip.
            <li key={`${entry.name}:${index}`} className={`${MUTED} break-words`} aria-label={`${entry.name} — ${entry.text}`} title={entry.detail}>
              <span className="font-mono text-[var(--ct-fg)]">{entry.name}</span> — {entry.text}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function RemoveConfirm({ view, onCancel, onConfirm }: { view: TeamChannelView; onCancel: () => void; onConfirm: () => void }) {
  return (
    <li role="group" aria-label={t("Remove {label}", { label: view.label })} data-testid="team-channel-remove-confirm"
      className="flex flex-wrap items-center gap-2 border-b border-[var(--ct-border)] px-3 py-2.5 text-[12px] last:border-b-0">
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{t("Remove {label}?", { label: view.label })}</span>
        <span className={`block ${MUTED}`}>Its teams leave the gallery. Teams already started keep running.</span>
      </span>
      <Button variant="ghost" className="text-xs" autoFocus onClick={onCancel}>Cancel</Button>
      <Button variant="danger" className="text-xs" onClick={onConfirm}>Remove</Button>
    </li>
  );
}

/** Team channels beside plugin channels: the official domios-teams channel and any community channel the owner adds. */
export function TeamChannelsCard({ transport }: { transport?: () => TeamTemplatesTransport }) {
  const remoteTarget = useSettingsRemoteTarget();
  const remotePeerId = transport ? undefined : remoteTarget?.id;
  const localRows = useTeamChannels();
  const [remoteRows, setRemoteRows] = useState<TeamChannelRow[] | null>(null);
  const rows = remotePeerId ? remoteRows : localRows;
  const resolveTransport = useMemo(
    () => transport ?? (remotePeerId ? () => createTeamTemplatesTransport(daemonTransportForPeer(remotePeerId)) : teamTemplatesTransport),
    [transport, remotePeerId],
  );
  const [loadError, setLoadError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addError, setAddError] = useState<{ field: ChannelFormField; message: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    if (remotePeerId) setRemoteRows(null);
    void Promise.resolve().then(() => resolveTransport().channels({ signal: controller.signal })).then(
      (list) => {
        if (controller.signal.aborted) return;
        if (remotePeerId) setRemoteRows(list.channels);
        else publishTeamChannels(list.channels);
      },
      (error: unknown) => { if (!controller.signal.aborted) setLoadError(error); },
    );
    return () => controller.abort();
  }, [resolveTransport, remotePeerId]);

  const run = useCallback(async (key: string, action: TeamChannelAction, fallback: string): Promise<string | null> => {
    setBusy(key);
    try {
      const list = await resolveTransport().channelAction(action);
      if (remotePeerId) setRemoteRows(list.channels);
      else publishTeamChannels(list.channels, { changed: true });
      return null;
    } catch (error) {
      return channelRefusalText(error, fallback);
    } finally {
      setBusy(null);
    }
  }, [resolveTransport, remotePeerId]);

  const add = useCallback(async (input: ChannelFormInput): Promise<boolean> => {
    const invalid = channelFormIssue(input, { nameRequired: false });
    setAddError(invalid);
    if (invalid) return false;
    const failure = await run("add", { action: "add", url: input.url.trim(), name: input.name.trim() || null }, t("Couldn't add this channel. Try again."));
    // The host refuses the address it could not use; name refusals are caught above.
    setAddError(failure ? { field: "url", message: failure } : null);
    if (failure) return false;
    setAddOpen(false);
    return true;
  }, [run]);

  const act = useCallback(async (key: string, action: TeamChannelAction, fallback: string) => {
    setActionError(await run(key, action, fallback));
  }, [run]);

  const views = (rows ?? []).map(teamChannelView);
  return (
    <SettingsCard icon={<Layers size={16} />} title={t("Team channels")}
      description={t("Where the teams in the gallery come from. Only the official channel updates on its own.")}>
      <div className="flex flex-col gap-3" data-testid="team-channels">
        {rows === null && !loadError && (
          <DeferredLoader state="present" aria-busy="true"><BusyState inline label={t("Loading team channels")} phase="work" /></DeferredLoader>
        )}
        {rows === null && loadError != null && <InlineErrorNotice error={loadError} operation={t("loading team channels")} />}
        {rows !== null && (
          <ul aria-label="Team channels" className="m-0 flex list-none flex-col overflow-hidden rounded-lg border border-[var(--ct-border)] p-0">
            {views.map((view) => confirming === view.name
              ? <RemoveConfirm key={view.name} view={view} onCancel={() => setConfirming(null)}
                onConfirm={() => { setConfirming(null); void act(`remove:${view.name}`, { action: "remove", name: view.name }, t("Couldn't remove {label}. Try again.", { label: view.label })); }} />
              : <ChannelRow key={view.name} view={view} busy={busy}
                onRefresh={() => { void act(`refresh:${view.name}`, { action: "refresh", name: view.name }, t("Couldn't refresh {label}. Try again.", { label: view.label })); }}
                onRemove={() => setConfirming(view.name)} />)}
          </ul>
        )}
        {actionError && <p role="alert" className="m-0 text-[12px] text-[var(--ct-err)]">{actionError}</p>}
        <ChannelAddForm testIdPrefix="team-channel" nameRequired={false} focusOnOpen busy={busy !== null} open={addOpen} error={addError?.message ?? null} errorField={addError?.field}
          onOpenChange={(open) => { setAddOpen(open); setAddError(null); }} onAdd={add} />
      </div>
    </SettingsCard>
  );
}
