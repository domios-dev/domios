import { BrandState } from "../brand/BrandState";
import { brandStateModel } from "../brand/brandStateModel";
import { t } from "../../i18n";

/** A peer's Main before its General is chosen has no session yet, and only that machine can choose it. */
export function RemoteSetupPending({ machineName }: { machineName: string }) {
  return (
    <div className="relative h-full w-full" data-testid="remote-setup-pending">
      <BrandState
        model={brandStateModel({ error: { title: t("{machineName} hasn't finished setup", { machineName }), sentence: t("Finish Get started on that machine. Its session appears here afterwards.") } })}
        className="absolute inset-0"
      />
    </div>
  );
}
