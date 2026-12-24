import { Button } from "../shared/Button";
import { mcpCommandLine, type McpEntry } from "./mcpConfigModel";
import type { McpConfigState } from "./useMcpConfig";
import { t } from "../../i18n";

/** How one server is started, where that is written, and what it says when run. */
export function McpServerSettings({
  entry,
  config,
  onEdit,
}: {
  entry: McpEntry;
  config: McpConfigState;
  onEdit: () => void;
}) {
  const check = config.checks[`${entry.scope}:${entry.name}`];
  const values = entry.transport === "http" ? entry.headers : entry.env;
  return (
    <div role="group" aria-label={t("Settings of {name}", { name: entry.name })} className="flex basis-full flex-col gap-1 pt-1">
      <code className="block break-words font-mono text-[11px] [overflow-wrap:anywhere]">{mcpCommandLine(entry)}</code>
      <p className="break-words text-[10px] text-[var(--ct-muted-fg)] [overflow-wrap:anywhere]">{entry.file}</p>
      {values.length > 0 && (
        <p className="break-words text-[10px] text-[var(--ct-muted-fg)]">{values.map((name) => `${name}=••••`).join(", ")}</p>
      )}
      {entry.envFrom.length > 0 && (
        <p className="break-words text-[10px] text-[var(--ct-muted-fg)]">{t("From your environment: {vars}", { vars: entry.envFrom.join(", ") })}</p>
      )}
      <div className="flex flex-wrap gap-1">
        <Button
          variant="ghost"
          size="compact"
          disabled={check === "running"}
          aria-label={t("Run {name} once", { name: entry.name })}
          title="Starts it the way it is written above, asks it to answer, then stops it"
          onClick={() => void config.check(entry)}
        >
          {check === "running" ? t("Running...") : t("Run it once")}
        </Button>
        {!entry.readOnly && <Button variant="ghost" size="compact" aria-label={t("Edit {name}", { name: entry.name })} onClick={onEdit}>Edit</Button>}
        {!entry.readOnly && (
          <Button
            variant="ghost"
            size="compact"
            disabled={config.busy}
            aria-label={t("Remove {name}", { name: entry.name })}
            onClick={() => void config.preview({ kind: "remove", scope: entry.scope, name: entry.name })}
          >
            Remove
          </Button>
        )}
      </div>
      {check && check !== "running" && check.op === "confirm" && (
        <div role="group" aria-label={t("Confirm running {name}", { name: entry.name })} className="flex flex-col gap-1">
          <p className="text-[11px]">{t("This comes with the project. It runs on this computer, in {folder}:", { folder: check.folder })}</p>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--ct-border)] px-2 py-1 font-mono text-[11px]">{check.command}</pre>
          {check.variables.length > 0 && <p className="text-[11px]">{t("It reads from your environment: {vars}", { vars: check.variables.join(", ") })}</p>}
          <div className="flex gap-1">
            <Button size="compact" aria-label={t("Run {name} from the project", { name: entry.name })} onClick={() => void config.check(entry, true)}>Run</Button>
            <Button variant="ghost" size="compact" onClick={() => config.forget(entry)}>Cancel</Button>
          </div>
        </div>
      )}
      {check && check !== "running" && check.op === "check" && (
        <div role="status">
          <p className={check.answered ? "text-[11px]" : "text-[11px] text-[var(--ct-err)]"}>{check.summary}</p>
          {check.output && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--ct-border)] px-2 py-1 font-mono text-[11px]">{check.output}</pre>
          )}
        </div>
      )}
    </div>
  );
}
