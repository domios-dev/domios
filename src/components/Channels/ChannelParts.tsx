import { useEffect, useId, useRef, type CSSProperties } from "react";
import { Plus } from "lucide-react";
import type { ChannelFormField, ChannelFormInput } from "./channelForm";
import { t } from "../../i18n";

/** Plugin and team channels share one look: a name with its Official/Custom badge, and one inline add form. */
export function ChannelBadge({ official, testId }: { official: boolean; testId?: string }) {
  return (
    <span
      data-testid={testId}
      style={{
        fontSize: 9.5,
        fontFamily: '"JetBrains Mono", ui-monospace, monospace',
        letterSpacing: 0,
        textTransform: "uppercase",
        borderRadius: 4,
        padding: "1px 5px",
        flex: "none",
        color: "var(--ct-muted)",
        border: "1px solid var(--ct-border-default)",
        background: official ? "var(--ct-bg-active)" : "transparent",
      }}
    >
      {official ? t("Official") : t("Custom")}
    </span>
  );
}

export function ChannelName({ label, official, id, badgeTestId }: { label: string; official: boolean; id?: string; badgeTestId?: string }) {
  return (
    <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
      <span id={id} style={{ fontSize: 12.5, fontWeight: 560, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      <ChannelBadge official={official} testId={badgeTestId} />
    </span>
  );
}

export function ChannelAddForm({
  testIdPrefix,
  nameRequired,
  busy,
  open,
  error = null,
  errorField = "url",
  focusOnOpen = false,
  onOpenChange,
  onAdd,
}: {
  testIdPrefix: string;
  nameRequired: boolean;
  busy: boolean;
  open: boolean;
  /** Move focus into the form when it opens, so a keyboard user lands on its first field. */
  focusOnOpen?: boolean;
  /** Why the last add failed, shown inside the form. */
  error?: string | null;
  /** The field the error is about; it is marked invalid and described by the error. */
  errorField?: ChannelFormField;
  onOpenChange: (open: boolean) => void;
  onAdd: (input: ChannelFormInput) => Promise<boolean>;
}) {
  const errorId = useId();
  const openButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);
  // Closing the form unmounts the focused control; focus returns to "Add channel" instead of dropping to the page.
  useEffect(() => {
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    const active = openButton.current?.ownerDocument.activeElement;
    if (closed && (!active || active === openButton.current?.ownerDocument.body)) openButton.current?.focus();
  }, [open]);
  const invalid = (field: ChannelFormField) => error && errorField === field ? { "aria-invalid": true, "aria-describedby": errorId } : {};
  if (!open) {
    return (
      <button ref={openButton} type="button" data-testid={`${testIdPrefix}-add-open`} onClick={() => onOpenChange(true)} style={addButtonStyle} className={FOCUS_RING}>
        <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
        Add channel
      </button>
    );
  }
  return (
    <form
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
      data-testid={`${testIdPrefix}-add-form`}
      aria-label="Add channel"
      // The owner's add handler validates in the app's own words; the browser's localized bubbles stay off.
      noValidate
      onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const ok = await onAdd({
          name: String(data.get("name") ?? ""),
          url: String(data.get("url") ?? ""),
        });
        if (!ok) return;
        form.reset();
      }}
    >
      <input data-testid={`${testIdPrefix}-name-input`} name="name" aria-label={nameRequired ? t("Channel name") : t("Channel name (optional)")}
        required={nameRequired} autoFocus={focusOnOpen} placeholder={nameRequired ? t("channel name") : t("name (optional)")} style={inputStyle} className={FOCUS_RING}
        {...invalid("name")} />
      <input data-testid={`${testIdPrefix}-url-input`} name="url" aria-label="Channel URL" required placeholder="channel URL" style={inputStyle} className={FOCUS_RING}
        {...invalid("url")} />
      {error && (
        <div id={errorId} role="alert" data-testid={`${testIdPrefix}-add-error`} style={{ fontSize: 11.5, lineHeight: 1.4, color: "var(--ct-err)", overflowWrap: "anywhere" }}>
          {error}
        </div>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" data-testid={`${testIdPrefix}-add-submit`} disabled={busy} style={{ ...smallButtonStyle, flex: 1 }} className={FOCUS_RING}>
          Add
        </button>
        <button type="button" data-testid={`${testIdPrefix}-add-cancel`} onClick={() => onOpenChange(false)} style={{ ...smallButtonStyle, flex: 1 }} className={FOCUS_RING}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The app's standard focus ring (globals.css), the same as the channel rows' buttons. */
const FOCUS_RING = "ct-focus-ring";

const addButtonStyle: CSSProperties = {
  width: "100%",
  minHeight: 34,
  borderRadius: 7,
  border: "1px solid var(--ct-border-default, rgba(255,255,255,0.12))",
  background: "transparent",
  color: "var(--ct-fg)",
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 7,
  fontSize: 12,
};

const smallButtonStyle: CSSProperties = {
  fontSize: 11.5,
  borderRadius: 6,
  padding: "6px 10px",
  border: "1px solid var(--ct-border-default, rgba(255,255,255,0.12))",
  background: "transparent",
  color: "var(--ct-fg)",
  cursor: "pointer",
};

const inputStyle: CSSProperties = {
  fontSize: 12,
  borderRadius: 6,
  padding: "7px 9px",
  border: "1px solid var(--ct-border-default, rgba(255,255,255,0.12))",
  background: "var(--ct-bg-elev, rgba(255,255,255,0.03))",
  color: "var(--ct-fg)",
};
