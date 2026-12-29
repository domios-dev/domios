import { t } from "../i18n";

export function providerUpdateFailure(reason: string): string {
  const unchanged = /CLI still uses (.+) \(version ([^)]+)\)\. The update went to another copy\./.exec(reason);
  if (unchanged) return t("CLI still uses {path} (version {version}). The update went to another copy.", { path: unchanged[1], version: unchanged[2] });
  const undeclared = /This copy is managed by Volta\. Run (.+); the provider has not declared its package\./.exec(reason);
  if (undeclared) return t("This copy is managed by Volta. Run {command}; the provider has not declared its package.", { command: undeclared[1] });
  const missing = /This copy is managed by Volta\. Run (.+); Volta was not found next to the CLI\./.exec(reason);
  if (missing) return t("This copy is managed by Volta. Run {command}; Volta was not found next to the CLI.", { command: missing[1] });
  return reason.trim() || t("Update failed");
}
