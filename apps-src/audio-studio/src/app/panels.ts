import type { PanelDef, UiModule } from '../shared/contract';

const discoveredUi = import.meta.glob<{ default: UiModule }>('/src/domains/*/ui.tsx', {
  eager: true,
});

export function discoverPanels(): PanelDef[] {
  const panels: PanelDef[] = [];
  for (const [, mod] of Object.entries(discoveredUi).sort(([a], [b]) => a.localeCompare(b))) {
    if (mod?.default?.panels && Array.isArray(mod.default.panels)) {
      panels.push(...mod.default.panels);
    }
  }
  return panels.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function getPanelsForRegion(
  panels: PanelDef[],
  region: PanelDef['region'],
): PanelDef[] {
  return panels.filter((p) => p.region === region);
}
