import { useCallback, useEffect, useState } from "react";
import { Smartphone, Trash2 } from "lucide-react";
import { invoke, listen } from "../../lib/bridge";
import { t } from "../../i18n";
import { formatPhoneSeen, type PairedPhone } from "./phoneDoorModel";

interface Props {
  active: boolean;
  touch?: boolean;
}

export function usePairedPhones(active: boolean) {
  const [phones, setPhones] = useState<PairedPhone[]>([]);

  const reload = useCallback(async (accept: () => boolean = () => true) => {
    try {
      const response = await invoke<{ phones?: PairedPhone[] }>("mobile_phones_list");
      if (accept() && Array.isArray(response?.phones)) {
        setPhones(response.phones);
      }
    } catch {
      // Keep current list on transient load failure.
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const refresh = () => {
      void reload(() => alive);
    };
    refresh();
    let stopChanged: (() => void) | undefined;
    let stopPaired: (() => void) | undefined;
    void listen("mobile-phones-changed", refresh).then((unlisten) => {
      if (alive) stopChanged = unlisten;
      else unlisten();
    });
    void listen("mobile-phone-paired", refresh).then((unlisten) => {
      if (alive) stopPaired = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      stopChanged?.();
      stopPaired?.();
    };
  }, [active, reload]);

  const remove = useCallback(async (phoneId: string) => {
    await invoke("mobile_phone_revoke", { phoneId });
    setPhones((current) => current.filter((phone) => phone.id !== phoneId));
  }, []);

  return { phones, remove, reload };
}

export function PairedPhonesList({ active, touch = false }: Props) {
  const { phones, remove, reload } = usePairedPhones(active);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const now = Date.now();

  useEffect(() => {
    if (!confirmingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === "Escape" || event.key === "Escape") {
        event.stopPropagation();
        setConfirmingId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmingId]);

  if (phones.length === 0) return null;

  const confirmRemove = async (phoneId: string) => {
    setBusyId(phoneId);
    setFailedId(null);
    try {
      await remove(phoneId);
      setConfirmingId(null);
      setFailedId(null);
    } catch {
      setConfirmingId(null);
      setFailedId(phoneId);
      void reload();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-testid="paired-phones-list" aria-label={t("Phones")}>
      <div className="ct-phone-door__sep" role="separator" />
      <div className="ct-phone-door__phones">
        {phones.map((phone) => {
          const pendingRemoval = Boolean(phone.pending_removal);
          const confirming = !pendingRemoval && confirmingId === phone.id;
          const busy = busyId === phone.id;
          const failed = failedId === phone.id;
          return (
            <div key={phone.id}>
              <div
                className={`ct-phone-door__phone-row${confirming ? " ct-phone-door__phone-row--confirming" : ""}${pendingRemoval ? " ct-phone-door__phone-row--pending" : ""}${touch ? " ct-phone-door__phone-row--touch" : ""}`}
                data-testid={`paired-phone-row-${phone.id}`}
              >
                <Smartphone size={15} strokeWidth={1.8} className="ct-phone-door__phone-icon" aria-hidden="true" />
                <span className="ct-phone-door__phone-name">{phone.name}</span>
                {pendingRemoval ? (
                  <>
                    <span className="ct-phone-door__phone-pending">{t("Not removed yet")}</span>
                    <button
                      type="button"
                      className="ct-phone-door__confirm-btn ct-phone-door__confirm-btn--danger"
                      disabled={busy}
                      onClick={() => void confirmRemove(phone.id)}
                    >
                      {t("Retry")}
                    </button>
                  </>
                ) : confirming ? (
                  <>
                    <button
                      type="button"
                      className="ct-phone-door__confirm-btn"
                      disabled={busy}
                      onClick={() => setConfirmingId(null)}
                    >
                      {t("Cancel")}
                    </button>
                    <button
                      type="button"
                      className="ct-phone-door__confirm-btn ct-phone-door__confirm-btn--danger"
                      disabled={busy}
                      onClick={() => void confirmRemove(phone.id)}
                    >
                      {t("Remove")}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="ct-phone-door__phone-meta">
                      {phone.connected ? (
                        <>
                          <i className="ct-phone-door__phone-dot" aria-hidden="true" />
                          <span>{t("connected")}</span>
                        </>
                      ) : (
                        formatPhoneSeen(phone.last_used_at_ms ?? phone.created_at_ms, now)
                      )}
                    </span>
                    <button
                      type="button"
                      className="ct-phone-door__phone-remove"
                      title={t("Remove")}
                      aria-label={t("Remove {phone}", { phone: phone.name })}
                      onClick={() => {
                        setFailedId(null);
                        setConfirmingId(phone.id);
                      }}
                    >
                      <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
              {pendingRemoval ? (
                <p role="alert" className="ct-phone-door__phone-error">
                  {t(
                    "Locked out now, but removal wasn't saved and this phone could come back after a restart.",
                  )}
                </p>
              ) : (
                failed && (
                  <p role="alert" className="ct-phone-door__phone-error">
                    {t("Couldn't remove")}
                  </p>
                )
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
