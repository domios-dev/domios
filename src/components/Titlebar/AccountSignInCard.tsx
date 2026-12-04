import { useState } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import { writeViewerClipboardText } from "../../lib/clipboardWrite";
import type { AccountLoginDetails } from "../Settings/accountModel";

export function AccountSignInCard({ details, submit }: { details: AccountLoginDetails; submit: (id: string, url: string) => Promise<boolean> }) {
  const [callback, setCallback] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  return <section aria-label="Account sign-in" className="px-3 py-2 text-xs">
    {details.browser_failed && <p role="status">Domios could not open your browser. Use the link below.</p>}
    {details.url && <>
      <p>Open this on this computer:</p>
      <a href={details.url} className="break-all underline" onClick={event => { event.preventDefault(); void nativeBridge.openUrl(details.url!); }}>{details.url}</a>
      <button type="button" onClick={() => { void writeViewerClipboardText(details.url!).then(setCopied); }}>{copied ? "Copied" : "Copy link"}</button>
      <form onSubmit={event => {
        event.preventDefault();
        const value = callback; setCallback(""); setBusy(true); setError(null);
        void submit(details.attempt_id, value).then(ok => { if (!ok) setError("The address could not be accepted. Check it and try again."); }).finally(() => setBusy(false));
      }}>
        <label>Signed in on another device? Paste the address you were redirected to
          <input type="text" value={callback} onChange={event => setCallback(event.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <button type="submit" disabled={busy || !callback.trim()}>Submit address</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </>}
  </section>;
}
