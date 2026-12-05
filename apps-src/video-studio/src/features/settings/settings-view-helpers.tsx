import React from 'react';
import {
  IconCopy,
  IconCpu,
  IconDownload,
  IconFolder,
  IconSend,
  IconServer,
  IconShieldCheck,
  IconTarget,
} from '@tabler/icons-react';
import './SettingsView.css';


import type { SettingsSectionId, RenderNodeStatus } from './settings-model';


export const SETTINGS_NAV_ITEMS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'project', label: 'Project', icon: <IconFolder size={15} stroke={1.75} /> },
  { id: 'libraries', label: 'Libraries', icon: <IconCopy size={15} stroke={1.75} /> },
  { id: 'nodes', label: 'Render nodes', icon: <IconServer size={15} stroke={1.75} /> },
  { id: 'engines', label: 'Engines', icon: <IconCpu size={15} stroke={1.75} /> },
  { id: 'gates', label: 'Gates', icon: <IconShieldCheck size={15} stroke={1.75} /> },
  { id: 'destinations', label: 'Destinations', icon: <IconTarget size={15} stroke={1.75} /> },
  { id: 'delivery', label: 'Delivery', icon: <IconSend size={15} stroke={1.75} /> },
  { id: 'import', label: 'Import', icon: <IconDownload size={15} stroke={1.75} /> },
];

export const SAMPLE_ENGINE_TEMPLATE = JSON.stringify(
  {
    id: 'example-adapter',
    name: 'Example adapter',
    adapterType: 'http-json',
    version: '1.0.0',
    inputs: [{ id: 'source', label: 'Source media', kind: 'image', required: true }],
    promptBlocks: [{ id: 'primary', label: 'Prompt', role: 'positive', required: true }],
    params: {
      steps: { label: 'Steps', type: 'integer', min: 1, max: 60, default: 20, unit: 'steps' },
    },
    outputs: [{ id: 'result', kind: 'video', format: 'mp4' }],
    transport: { type: 'http-json', timeoutSec: 120 },
    capabilities: { progress: true },
  },
  null,
  2,
);

export function renderNodeStatusBadge(status?: RenderNodeStatus) {
  switch (status) {
    case 'online':
      return (
        <span className="vs-settings-status">
          <span className="vs-settings-dot is-ok" aria-hidden="true" />
          <span>Online</span>
        </span>
      );
    case 'busy':
      return (
        <span className="vs-settings-status">
          <span className="vs-settings-dot is-warn" aria-hidden="true" />
          <span>Busy</span>
        </span>
      );
    case 'offline':
      return (
        <span className="vs-settings-status vs-settings-status-muted">
          <span className="vs-settings-dot" aria-hidden="true" />
          <span>Offline</span>
        </span>
      );
    default:
      return (
        <span className="vs-settings-status vs-settings-status-muted">
          <span className="vs-settings-dot" aria-hidden="true" />
          <span>Not tested</span>
        </span>
      );
  }
}

// ============================================================================
// Main SettingsView Component
// ============================================================================
