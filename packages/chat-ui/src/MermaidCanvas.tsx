import { useMemo } from "react";
import { t } from "@codeterm/chat-core";
import { mermaidSvgSize } from "./mermaidFullscreen";
import { ZoomCanvas } from "./ZoomCanvas";

export function MermaidCanvas({ svg }: { svg: string }) {
  const bounds = useMemo(() => ({ x: 0, y: 0, ...(mermaidSvgSize(svg) ?? { width: 800, height: 600 }) }), [svg]);
  return <ZoomCanvas bounds={bounds} wheelBehavior="pan" fitLabel={t("Fit Mermaid diagram to viewport")} resetLabel={t("Reset Mermaid diagram to 100%")}>
    <div style={{ width: bounds.width, height: bounds.height }} className="[&>svg]:block [&>svg]:h-full [&>svg]:w-full [&>svg]:max-w-none" dangerouslySetInnerHTML={{ __html: svg }} />
  </ZoomCanvas>;
}
