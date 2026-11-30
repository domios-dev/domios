import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import { type CloseConfirmGroup, type CloseConfirmTargetKind, stripTabOwnerPrefix } from "../shared/closeConfirmModel";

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
              kind: "Blueprint",
              icon: "blueprint",
            })),
            testId: "close-group-blueprints",
            count: blueprints.length,
          },
        ]
      : [];

  return (
    <CloseConfirmDialog
      title={`Close ${name}?`}
      subtitleKind={kind}
      machineName={machineName}
      machineKind={machineKind}
      consequence={blueprints.length === 1 ? "Its running Blueprint stops." : "Its running Blueprints stop."}
      groups={groups}
      confirmLabel="Close tab"
      ariaLabel={`Close ${name}${machineName ? ` on ${machineName}` : ""}`}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
