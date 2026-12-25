import { BlueprintProjectionValue } from "./BlueprintProjectionValue";
import { useEffect, useState } from "react";
import type { BlueprintViewerHistory } from "../../lib/blueprintApi";
import { blueprintDiffModel } from "./blueprintDiffModel";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { UI_INPUT } from "../shared/design";
import { Loader } from "../shared/Loader";
import { t } from "../../i18n";

export function BlueprintSemanticDiff({ load }: { load: () => Promise<BlueprintViewerHistory> }) {
  const [history, setHistory] = useState<BlueprintViewerHistory | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [version, setVersion] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    void load().then((history) => { if (active) { setHistory(history); setVersion(history.current_version); } }).catch((error: unknown) => { if (active) setError(error); });
    return () => { active = false; };
  }, [load]);
  const selected = history?.versions.find((entry) => entry.version === version);
  const rows = selected?.diff ? blueprintDiffModel(selected.diff) : [];
  return <section aria-label="Semantic diff" className="ct-card ct-card--static bp-panel">
    {error != null && <InlineErrorNotice error={error} operation={t("reading Blueprint definition history")} blocking />}
    {!history && !error && <Loader variant="compact" label={t("Reading definition history…")} />}
    {history && <>
      <label className="ct-job-note flex items-center gap-2"><span>Definition version</span> <select aria-label="Definition version" className={UI_INPUT.select} value={version ?? ""} onChange={(event) => setVersion(Number(event.target.value))}>{history.versions.map((entry) => <option key={entry.version} value={entry.version}>{entry.version}</option>)}</select></label>
      {history.history_truncated && <p role="status" className="ct-job-note">Earlier definition history is unavailable.</p>}
      <p className="bp-panel__title">{selected?.replaces != null ? t("Version {from} → {to}", { from: selected.replaces, to: selected.version }) : t("Initial retained definition")}</p>
      {rows.length > 0 && <table className="bp-table"><caption>Semantic changes</caption><thead><tr><th>Graph</th><th>Node</th><th>Change</th><th>Field</th></tr></thead><tbody>{rows.map((row, index) => <tr key={index}><td>{row.scope}</td><td>{row.node ?? "—"}</td><td>{row.kind}</td><td>{row.field}</td></tr>)}</tbody></table>}
      {selected?.before && <BlueprintProjectionValue value={selected.before} label={t("Before definition and callees")} />}
      {selected?.after && <BlueprintProjectionValue value={selected.after} label={t("After definition and callees")} />}
      {selected?.replaces != null && !selected.diff && <p role="status" className="ct-job-note">Predecessor definition unavailable; comparison cannot be shown.</p>}
      {selected?.diff && rows.length === 0 && <p role="status" className="ct-job-note">No semantic changes.</p>}
    </>}
  </section>;
}
