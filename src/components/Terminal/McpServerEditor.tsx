import { useState } from "react";
import { Button } from "../shared/Button";
import { mcpFormChange, mcpScopeLabel, type McpForm, type McpFormValue, type McpScope } from "./mcpConfigModel";
import type { McpConfigState } from "./useMcpConfig";
import { t } from "../../i18n";

const FIELD = "w-full min-w-0 rounded border border-[var(--ct-border)] bg-transparent px-2 py-1 text-xs";
const CODE = "max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--ct-border)] px-2 py-1 font-mono text-[11px]";

/** Add or change one server; nothing is written until the review step is saved. */
export function McpServerEditor({
  initial,
  scopes,
  config,
  onCancel,
}: {
  initial: McpForm;
  scopes: McpScope[];
  config: McpConfigState;
  onCancel: () => void;
}) {
  const [form, setForm] = useState(initial);
  const set = (patch: Partial<McpForm>) => setForm((current) => ({ ...current, ...patch }));
  const setValue = (at: number, patch: Partial<McpFormValue>) =>
    set({ values: form.values.map((item, i) => i === at ? { ...item, ...patch } : item) });
  const address = form.kind === "address";
  const noun = address ? "header" : "variable";

  return (
    <div role="group" aria-label={form.create ? t("Add MCP server") : t("Edit {name}", { name: form.name })} className="flex min-h-0 flex-col gap-2 overflow-y-auto">
      {form.create && (
        <>
          <input className={FIELD} aria-label="Server name" placeholder="Name" value={form.name} onChange={(e) => set({ name: e.target.value })} />
          <select className={FIELD} aria-label="Where to save" value={form.scope} onChange={(e) => set({ scope: e.target.value as McpScope })}>
            {scopes.map((scope) => <option key={scope} value={scope}>{mcpScopeLabel(scope)}</option>)}
          </select>
          <select
            className={FIELD}
            aria-label="Connection type"
            value={form.kind}
            onChange={(e) => set({ kind: e.target.value as McpForm["kind"], values: [] })}
          >
            <option value="command">Command</option>
            <option value="address">Address</option>
          </select>
        </>
      )}
      {address ? (
        <input className={FIELD} aria-label="Address" placeholder="https://" value={form.url} onChange={(e) => set({ url: e.target.value })} />
      ) : (
        <>
          <input className={FIELD} aria-label="Command" placeholder="Command" value={form.command} onChange={(e) => set({ command: e.target.value })} />
          <textarea className={FIELD} aria-label="Arguments, one per line" placeholder="Arguments, one per line" rows={3} value={form.args} onChange={(e) => set({ args: e.target.value })} />
        </>
      )}
      {form.values.map((item, i) => (
        <div key={i} className="flex items-center gap-1">
          <input className={FIELD} aria-label={address ? t("Name of header {index}", { index: i + 1 }) : t("Name of variable {index}", { index: i + 1 })} placeholder="Name" value={item.name} onChange={(e) => setValue(i, { name: e.target.value, saved: false })} />
          <input
            className={FIELD}
            type="password"
            autoComplete="off"
            aria-label={address ? t("Value of header {index}", { index: i + 1 }) : t("Value of variable {index}", { index: i + 1 })}
            placeholder={item.saved ? t("unchanged") : t("Value")}
            value={item.value}
            onChange={(e) => setValue(i, { value: e.target.value })}
          />
          <Button variant="ghost" size="compact" aria-label={address ? t("Remove header {index}", { index: i + 1 }) : t("Remove variable {index}", { index: i + 1 })} onClick={() => set({ values: form.values.filter((_, at) => at !== i) })}>
            Remove
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="compact" onClick={() => set({ values: [...form.values, { name: "", value: "", saved: false }] })}>
          {address ? t("Add header") : t("Add variable")}
        </Button>
        <div className="flex gap-1">
          <Button variant="ghost" size="compact" onClick={onCancel}>Cancel</Button>
          <Button size="compact" disabled={config.busy} onClick={() => void config.preview(mcpFormChange(form))}>Review</Button>
        </div>
      </div>
      {config.list && <p className="text-[11px] text-[var(--ct-muted-fg)]">{config.list.envHint}</p>}
    </div>
  );
}

/** Exactly what will change in which file, before anything is written. */
export function McpChangeReview({ config, onSaved }: { config: McpConfigState; onSaved: () => void }) {
  const { review } = config;
  if (!review) return null;
  return (
    <div role="group" aria-label="Review the change" className="flex min-h-0 flex-col gap-2 overflow-y-auto">
      <p className="break-words [overflow-wrap:anywhere]">{review.plan.path}</p>
      {review.plan.before && (
        <>
          <span className="text-[11px] text-[var(--ct-muted-fg)]">Now</span>
          <pre data-testid="mcp-review-before" className={CODE}>{review.plan.before}</pre>
        </>
      )}
      <span className="text-[11px] text-[var(--ct-muted-fg)]">{review.plan.after ? t("After") : t("This server is removed.")}</span>
      {review.plan.after && <pre data-testid="mcp-review-after" className={CODE}>{review.plan.after}</pre>}
      {review.plan.note && <p className="text-[11px] text-[var(--ct-warn)]">{review.plan.note}</p>}
      <div className="flex justify-end gap-1">
        <Button variant="ghost" size="compact" disabled={config.busy} onClick={config.back}>Back</Button>
        <Button
          size="compact"
          disabled={config.busy}
          onClick={() => void config.save().then((saved) => { if (saved) onSaved(); })}
        >
          Save
        </Button>
      </div>
    </div>
  );
}
