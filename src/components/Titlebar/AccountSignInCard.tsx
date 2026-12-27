import { useState } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import { writeViewerClipboardText } from "../../lib/clipboardWrite";
import type { AccountLoginDetails } from "../Settings/accountModel";
import { Button } from "../shared/Button";
import { t } from "../../i18n";

/**
 * The sign-in fallback inside the account menu: the link to open (one truncated line, full address in its title,
 * with Copy beside it) and, for a sign-in finished on another device, a field for the address it landed on.
 */
export function AccountSignInCard({ details, submit }: { details: AccountLoginDetails; submit: (id: string, url: string) => Promise<boolean> }) {
  const [callback, setCallback] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  return <section aria-label="Account sign-in" className="flex w-[300px] max-w-full flex-col gap-2.5 px-3 py-2.5 text-xs text-[var(--ct-fg)]">
    {details.browser_failed && <p role="status" className="m-0 text-[var(--ct-muted-fg)]">Domios could not open your browser. Use the link below.</p>}
    {details.url && <>
      <div className="flex flex-col gap-1.5">
        <p className="m-0 text-[var(--ct-muted-fg)]">Open this on this computer:</p>
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--ct-fg)_6%,transparent)] py-1 pl-2.5 pr-1">
          <a href={details.url} title={details.url} className="min-w-0 flex-1 truncate text-[var(--ct-accent)] underline-offset-2 hover:underline"
            onClick={event => { event.preventDefault(); void nativeBridge.openUrl(details.url!); }}>{details.url}</a>
          <Button type="button" variant="ghost" size="compact" className="shrink-0"
            onClick={() => { void writeViewerClipboardText(details.url!).then(setCopied); }}>{copied ? t("Copied") : t("Copy link")}</Button>
        </div>
      </div>
      <form className="flex flex-col gap-1.5" onSubmit={event => {
        event.preventDefault();
        const value = callback; setCallback(""); setBusy(true); setError(null);
        void submit(details.attempt_id, value).then(ok => { if (!ok) setError(t("The address could not be accepted. Check it and try again.")); }).finally(() => setBusy(false));
      }}>
        <label className="flex flex-col gap-1.5 text-[var(--ct-muted-fg)]">Signed in on another device? Paste the address you were redirected to
          <input type="text" value={callback} onChange={event => setCallback(event.target.value)} autoComplete="off" spellCheck={false}
            placeholder="http://127.0.0.1/…" className="ct-input ct-input--compact w-full" />
        </label>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" size="compact" loading={busy} disabled={busy || !callback.trim()}>Submit address</Button>
        </div>
        {error && <p role="alert" className="m-0 text-[var(--ct-red,var(--ct-danger))]">{error}</p>}
      </form>
    </>}
  </section>;
}
