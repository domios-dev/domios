import { t } from "../../i18n";
export function developmentBuildLabel(isDevelopment: boolean, version: string): string | null {
  return isDevelopment ? t("DEV · v{version}", { version }) : null;
}
