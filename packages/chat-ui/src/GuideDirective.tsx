import React, { createContext, useContext } from "react";
import { BookOpen } from "lucide-react";
import { parseDsBlocks, serializeDsBlock, t } from "@codeterm/chat-core";
import { ChatBlockFrame } from "./blocks/ChatBlockFrame";

interface GuideSection {
  id: string;
  title: string;
  subtitle?: string;
}

interface GuideNavigation {
  sections: readonly GuideSection[];
  onOpen: (sectionId: string) => void;
}

const GuideNavigationContext = createContext<GuideNavigation | null>(null);

export function useGuideNavigation() {
  return useContext(GuideNavigationContext);
}

export function GuideNavigationProvider({
  sections,
  onOpen,
  children,
}: GuideNavigation & { children: React.ReactNode }) {
  return (
    <GuideNavigationContext.Provider value={{ sections, onOpen }}>
      {children}
    </GuideNavigationContext.Provider>
  );
}

export function parseGuideDirective(source: string): string | null {
  const segments = parseDsBlocks(source).filter((segment) => segment.type !== "markdown" || segment.text.trim());
  const block = segments.length === 1 && segments[0].type === "block" ? segments[0].block : null;
  return block?.kind === "guide" ? block.section : null;
}

export function GuideDirective({ sectionId }: { sectionId: string }) {
  const navigation = useContext(GuideNavigationContext);
  const section = navigation?.sections.find((entry) => entry.id === sectionId);
  const destination = section ?? navigation?.sections[0];
  const notice = section ? null : (
    <span data-testid="chat-guide-notice">
      {navigation ? t("Guide section unavailable. Open the first section.") : t("Guide navigation is unavailable in this view.")}
    </span>
  );
  return (
    <div data-testid="chat-ds-guide" data-guide-section={sectionId}>
      <ChatBlockFrame
        name="guide"
        source={serializeDsBlock({ kind: "guide", section: sectionId })}
        title={destination?.title ?? t("Guide")}
        askTitle={destination?.title ?? "Guide"}
        icon={<BookOpen size={18} aria-hidden="true" />}
        summary={notice ?? destination?.subtitle}
        actions={[{
          id: "open",
          label: t("Open guide"),
          ariaLabel: destination ? t("Open Guide: {title}", { title: destination.title }) : t("Open Guide"),
          primary: true,
          disabled: !navigation || !destination,
          run: () => {
            if (destination) navigation?.onOpen(destination.id);
          },
        }]}
      />
    </div>
  );
}
