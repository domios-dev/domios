import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import { type CloseConfirmGroup, type CloseConfirmTargetKind, stripTabOwnerPrefix } from "../shared/closeConfirmModel";
import { t } from "../../i18n";

export function BlueprintOwnerCloseDialog({
  owner,
  kind = "Tab",
  machineName,
  machineKind,
  blueprints,
  onConfirm,
  onCancel,
}: {
  owner: string;
  kind?: CloseConfirmTargetKind;
  machineName?: string;
  machineKind?: string | null;
  blueprints: readonly string[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const name = stripTabOwnerPrefix(owner);
  const groups: CloseConfirmGroup[] =
    blueprints.length > 0
      ? [
          {
            id: "blueprints",
            rows: blueprints.map((blueprint, index) => ({
              id: `blueprint-${index}-${blueprint}`,
              name: blueprint,
              icon: "blueprint",
            })),
            testId: "close-group-blueprints",
            count: blueprints.length,
          },
        ]
      : [];

  return (
    <CloseConfirmDialog
      title={t("Close {name}?", { name })}
      subtitleKind={kind}
      machineName={machineName}
      machineKind={machineKind}
      consequence={blueprints.length === 1 ? t("Its running Blueprint stops.") : t("Its running Blueprints stop.")}
      groups={groups}
      confirmLabel={t("Close tab")}
      ariaLabel={machineName ? t("Close {name} on {machine}", { name, machine: machineName }) : t("Close {name}", { name })}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
