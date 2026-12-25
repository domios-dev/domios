import { MachineProvenance } from "../shared/MachineProvenance";
import type { Service } from "./types";
import { formatFuture } from "../../lib/formatters";
import { t } from "../../i18n";

const GRID_COLS = "14px 2fr 1fr 110px 70px 24px";

interface Props {
  service: Service;
  host: string;
  onClick: () => void;
}

function statusInfo(svc: Service): { label: string; color: string } {
  if (!svc.enabled) return { label: t("disabled"), color: "var(--ct-muted)" };
  if (svc.last_run_status === "running") return { label: t("running"), color: "var(--ct-yellow)" };
  if (svc.last_run_status === "failed") return { label: t("failed"), color: "var(--ct-red)" };
  if (svc.next_run) return { label: formatFuture(svc.next_run), color: "var(--ct-fg)" };
  return { label: t("idle"), color: "var(--ct-muted)" };
}

export function CronRow({ service, host, onClick }: Props) {
  const { label, color } = statusInfo(service);
  return (
    <div
      data-testid="cron-row"
      data-service-name={service.name}
      data-source-peer={service.source_peer ?? "local"}
      data-source-peer-id={service.source_peer_id ?? "local"}
      data-stale={String(!!service.stale)}
      onClick={onClick}
      className={`ct-row grid items-center px-2 py-1.5 cursor-pointer${service.stale ? " opacity-60" : ""}`}
      style={{ gridTemplateColumns: GRID_COLS }}
    >
      <span style={{ color }}>{service.stale ? "◌" : "●"}</span>
      <span className="text-[var(--ct-fg)] text-xs truncate" title={service.name}>
        {service.name}
        {service.stale && (
          <span
            data-testid="cron-stale-badge"
            className="ml-1.5 text-[9px] uppercase text-[var(--ct-yellow)]"
            title={service.peer_online === false ? t("Last known cron — peer is offline") : t("Last known cron — peer unreachable")}
          >
            cached
          </span>
        )}
      </span>
      <span className="text-[var(--ct-muted)] text-[11px] truncate" title={host}>
        <MachineProvenance name={host} peerId={service.source_peer_id} remote={!!service.source_peer} />
      </span>
      <span className="text-[10px]" style={{ color }}>
        {label}
      </span>
      <span className="text-[var(--ct-muted)] text-[10px] font-mono truncate" title={service.schedule ?? ""}>
        {service.schedule ?? "-"}
      </span>
      <span className="text-[var(--ct-muted)]">›</span>
    </div>
  );
}

export const CRON_GRID_COLS = GRID_COLS;
