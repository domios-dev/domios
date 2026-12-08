import { useEffect, useState } from 'react';
import { apiGet } from './api';
import type { ExportCapabilities } from './ExportSheet';

/** What this server can export; the sheet offers only that. Asked again each time the sheet opens. */
export function useExportCapabilities(open: boolean): ExportCapabilities | null {
  const [capabilities, setCapabilities] = useState<ExportCapabilities | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void apiGet<{ exportCapabilities?: ExportCapabilities }>('health')
      .then((health) => { if (live) setCapabilities(health?.exportCapabilities ?? null); })
      .catch(() => { if (live) setCapabilities(null); });
    return () => { live = false; };
  }, [open]);
  return capabilities;
}
