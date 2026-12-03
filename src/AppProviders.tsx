import type { ReactNode } from "react";
import { SharedSidebarDnd } from "./components/Sidebar/sortable";
import { LiveTranscriptHost } from "./components/Terminal/LiveTranscriptHost";
import { useAccount } from "./components/Settings/useAccount";
import { PageDataProvider } from "./hooks/PageDataProvider";
import { UpdatePanelProvider } from "./hooks/useUpdatePanel";
import { UpdateProvider } from "./hooks/useUpdate";
import { MultiplexerProvider } from "./store/multiplexer";

export function AppProviders({ children }: { children: ReactNode }) {
  const { model } = useAccount();
  const pairedCacheAccount = model.kind === "signed_in" ? model.identity.uid
    : model.kind === "pending" ? false : null;
  return (
    <MultiplexerProvider pairedCacheAccount={pairedCacheAccount}>
      <PageDataProvider>
        <UpdateProvider>
          <UpdatePanelProvider>
            <LiveTranscriptHost>
              <SharedSidebarDnd>{children}</SharedSidebarDnd>
            </LiveTranscriptHost>
          </UpdatePanelProvider>
        </UpdateProvider>
      </PageDataProvider>
    </MultiplexerProvider>
  );
}
