import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useChatStatusScope } from "./ChatStatusScope";
import { useComposerSignInBounds } from "./useComposerSignInBounds";
import { AnchoredPopoverVisibility } from "../shared/AnchoredPopover";

function useSignInContents(content: HTMLDivElement) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    host.current?.append(content);
    return () => content.remove();
  }, [content]);
  return host;
}

function SignInContents({ content }: { content: HTMLDivElement }) {
  return <div ref={useSignInContents(content)} />;
}

export function useComposerSignInOverlay(): ReactNode {
  const scope = useChatStatusScope();
  const active = Boolean(scope && [...scope.entries.values()].some(entry => entry.signIn));
  return active && scope?.signInContent ? <SignInContents content={scope.signInContent} /> : null;
}

export function ComposerSignInSurface({ children, overlay }: { children: ReactNode; overlay?: ReactNode }) {
  const covered = Boolean(overlay);
  const { surfaceRef, editorRef } = useComposerSignInBounds(covered);
  return <div ref={surfaceRef} className="ct-composer-sign-in-surface">
    <div ref={editorRef} inert={covered || undefined} aria-hidden={covered || undefined}
      style={{ visibility: covered ? "hidden" : undefined }}><AnchoredPopoverVisibility visible={!covered}>{children}</AnchoredPopoverVisibility></div>
    {overlay && <div className="ct-composer-sign-in-overlay">{overlay}</div>}
  </div>;
}
