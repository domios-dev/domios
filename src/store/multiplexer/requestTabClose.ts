type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;
type TabCloseResult = { confirmation_required?: boolean; confirmation_message?: string };

export async function requestTabClose(invoke: Invoke, workspaceId: string, tabId: string): Promise<boolean> {
  const target = { workspaceId, tabId };
  const result = await invoke<TabCloseResult>("mux_close_tab", target);
  if (!result?.confirmation_required) return true;
  const prompt = result.confirmation_message?.trim() || "Close and keep the lane recoverable?";
  if (!window.confirm(prompt)) return false;
  const confirmed = await invoke<TabCloseResult>("mux_close_tab", { ...target, force: true });
  if (confirmed?.confirmation_required) throw new Error("The daemon did not accept the close confirmation.");
  return true;
}
