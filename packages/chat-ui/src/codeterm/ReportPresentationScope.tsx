import { createContext, useContext, useMemo, type ReactNode } from "react";

const EMPTY_CALLS: ReadonlySet<string> = new Set();
const ReportPresentationContext = createContext({ ownedCallIds: EMPTY_CALLS, inCommandRun: false });

export function ReportPresentationScope({ ownedCallIds, children }: { ownedCallIds: ReadonlySet<string>; children: ReactNode }) {
  const value = useMemo(() => ({ ownedCallIds, inCommandRun: false }), [ownedCallIds]);
  return <ReportPresentationContext.Provider value={value}>{children}</ReportPresentationContext.Provider>;
}

export function ReportCommandMember({ children }: { children: ReactNode }) {
  const parent = useContext(ReportPresentationContext);
  const value = useMemo(() => ({ ...parent, inCommandRun: true }), [parent]);
  return <ReportPresentationContext.Provider value={value}>{children}</ReportPresentationContext.Provider>;
}

export function useReportPresentation(callId: string | undefined) {
  const value = useContext(ReportPresentationContext);
  return { owned: callId !== undefined && value.ownedCallIds.has(callId), inCommandRun: value.inCommandRun };
}
