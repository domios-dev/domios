import { t } from "../../i18n";
/** Answer of `GET /api/machine-load`; null means the machine could not measure that value. */
export interface MachineLoad {
  state: "ok" | "low_memory" | "low_disk" | "overloaded";
  cpu_percent: number | null;
  memory_available_bytes: number | null;
  memory_total_bytes: number | null;
  disk_free_bytes: number | null;
  disk_total_bytes: number | null;
}

const gigabytes = (bytes: number) => t("{fixed} GB", { fixed: (bytes / 1024 ** 3).toFixed(1) });

/** The cause and its number, or null while the machine is fine or the number is missing. */
export function machineLoadWarning(load: MachineLoad | null | undefined, machine: string): { label: string; detail: string } | null {
  switch (load?.state) {
    case "low_memory":
      if (load.memory_available_bytes === null || load.memory_total_bytes === null) return null;
      return {
        label: t("Low memory: {gigabytes} free", { gigabytes: gigabytes(load.memory_available_bytes) }),
        detail: t("{machine} has {available} of {total} memory available. Agents and builds may stall.", {
          machine,
          available: gigabytes(load.memory_available_bytes),
          total: gigabytes(load.memory_total_bytes),
        }),
      };
    case "low_disk":
      if (load.disk_free_bytes === null || load.disk_total_bytes === null) return null;
      return {
        label: t("Low disk: {gigabytes} free", { gigabytes: gigabytes(load.disk_free_bytes) }),
        detail: t("{machine} has {free} of {total} free on the disk with Domios data. Work fails once it is full.", {
          machine,
          free: gigabytes(load.disk_free_bytes),
          total: gigabytes(load.disk_total_bytes),
        }),
      };
    case "overloaded":
      if (load.cpu_percent === null) return null;
      return {
        label: t("Overloaded: CPU {round}%", { round: Math.round(load.cpu_percent) }),
        detail: t("{machine} has kept its CPU at {percent}% for several minutes. Agents and builds run slowly.", {
          machine,
          percent: Math.round(load.cpu_percent),
        }),
      };
    default:
      return null;
  }
}
