import { SidebarWorkspaceTabs, type SidebarWorkspaceTabsProps } from "./SidebarWorkspaceTabs";

interface GeneralWorkspaceTabsProps extends Omit<
  SidebarWorkspaceTabsProps,
  "onNewSession" | "newSessionTitle" | "newSessionLabel" | "newSessionDisabledReason"
> {
  providerId?: string;
  generalCwd: string | null;
}

/**
 * The General workspace's tree. A machine has one General agent, so General offers no New session:
 * starting fresh happens inside that one tab (its menu's restart into a new session).
 */
export function GeneralWorkspaceTabs({
  providerId: _providerId,
  generalCwd: _generalCwd,
  ...props
}: GeneralWorkspaceTabsProps) {
  return <SidebarWorkspaceTabs {...props} />;
}
