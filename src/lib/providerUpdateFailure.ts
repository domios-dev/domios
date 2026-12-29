import { t } from "../i18n";

export function providerUpdateFailure(reason: string): string {
  const detail = reason.split("CLI update failed: ").at(-1)?.trim() ?? reason;
  const unchanged = /^(.+) is still (\S+)\. The update to (\S+) did not take effect\.\nIn use: (.+)$/.exec(detail);
  if (unchanged) return t("{provider} is still {version}. The update to {target} did not take effect.\nIn use: {path}", { provider: unchanged[1], version: unchanged[2], target: unchanged[3], path: unchanged[4] });
  const undeclared = /This copy is managed by Volta\. Run (.+); the provider has not declared its package\./.exec(reason);
  if (undeclared) return t("This copy is managed by Volta. Run {command}; the provider has not declared its package.", { command: undeclared[1] });
  const missing = /This copy is managed by Volta\. Run (.+); Volta was not found next to the CLI\./.exec(reason);
  if (missing) return t("This copy is managed by Volta. Run {command}; Volta was not found next to the CLI.", { command: missing[1] });
  return reason.trim() || t("Update failed");
}
