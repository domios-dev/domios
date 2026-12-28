import type { ReactNode } from "react";
import { t } from "@codeterm/chat-core";

export function PreviewHeader({ name, path, icon, onOpen, openLabel, title }: {
  name: string;
  path?: string;
  icon?: ReactNode;
  onOpen: () => void;
  openLabel: string;
  title?: string;
}) {
  return <header className="ct-preview-header" data-preview-header>
    {icon}
    <span className="ct-preview-header__name" title={path ?? name} tabIndex={path ? 0 : undefined} aria-description={path}>{name}</span>
    <button type="button" className="ct-preview-open" aria-label={openLabel} aria-description={path}
      title={title ?? t("Open")} onClick={onOpen}>{t("Open")}</button>
  </header>;
}
