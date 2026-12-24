/**
 * Capability chip, rendered identically across the grant dialog, card, and settings.
 * Variants: granted (active), denied (requested-but-withheld), system (declared plugin capability).
 */
import { Chip, type ChipVariant as SharedChipVariant } from "../shared/Chip";
import { msg, t } from "../../i18n";

export type ChipVariant = "granted" | "denied" | "system";

const SHARED_VARIANT: Record<ChipVariant, SharedChipVariant> = {
  granted: "muted",
  denied: "muted",
  system: "default",
};

const VARIANT_CLASS: Record<ChipVariant, string> = {
  granted: "bg-[color-mix(in_srgb,var(--ct-fg)_2.5%,transparent)] text-[var(--ct-muted-fg)]",
  denied: "opacity-60 text-[var(--ct-muted)]",
  system: "bg-[color-mix(in_srgb,var(--ct-fg)_4%,transparent)] text-[var(--ct-fg)]",
};

export function CapabilityChip({
  label,
  variant = "granted",
  title,
}: {
  label: string;
  variant?: ChipVariant;
  title?: string;
}) {
  return (
    <Chip
      variant={SHARED_VARIANT[variant]}
      title={title}
      data-testid="extensions-capability-chip"
      data-capability-label={label}
      data-capability-variant={variant}
      className={`px-2.5 py-0.5 text-[11.5px] font-normal whitespace-nowrap ${VARIANT_CLASS[variant]}`}
    >
      {label}
    </Chip>
  );
}

/** Human sentence-case labels for declared plugin capability flags. */
export const PLUGIN_CAPABILITY_LABELS: Record<string, string> = {
  agent_provider: msg("Agent harness"),
  secret_backend: msg("Secret store"),
  transcriber: msg("Live transcription"),
  glance_view: msg("Glance panel"),
  status_bubble: msg("Status indicator"),
  view: msg("Plugin view"),
  chat_backend: msg("Chat backend"),
  chat_preprocessor: msg("Message preprocessor"),
  graph_nodes: msg("Blueprint steps"),
  local_recording_trigger: msg("Recording trigger"),
};

export function pluginCapabilityLabel(id: string): string {
  const known = PLUGIN_CAPABILITY_LABELS[id];
  if (known) return t(known);
  const words = id.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

/** Concise sentence-case labels for granted permission chips in plugin details. */
export const PERMISSION_CHIP_LABELS: Record<string, string> = {
  local_recording: msg("Microphone recording"),
  manage_workspaces: msg("Manage workspaces"),
  spawn_agents: msg("Spawn agents"),
  agent_commands: msg("Agent commands"),
  surfaces: msg("Live surfaces"),
  write_tabs: msg("Write to tabs"),
  send_input: msg("Send tab input"),
  read_tabs: msg("Read tabs"),
  read_output: msg("Read tab output"),
  read_audio: msg("Voice notes"),
  network: msg("Network access"),
  subprocess: msg("Local tools"),
  secrets: msg("Secret store"),
  analytics: msg("Usage analytics"),
  manage_crons: msg("Scheduled jobs"),
  admin: msg("Full control"),
  chat_backend: msg("Chat tab"),
  chat_preprocessor: msg("Message transforms"),
};

export function permissionChipLabel(id: string): string {
  const known = PERMISSION_CHIP_LABELS[id];
  if (known) return t(known);
  const words = id.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

/** Human-readable line for a capability id (Chrome-style permission wording). */
export const CAPABILITY_LABELS: Record<string, string> = {
  local_recording: msg("Start and stop your selected microphone recording"),
  manage_workspaces: msg("Create & manage its workspaces"),
  spawn_agents: msg("Spawn AI agents"),
  agent_commands: msg("Receive commands from your agents"),
  surfaces: msg("Drive its live surfaces for your agents"),
  write_tabs: msg("Type into its tabs"),
  send_input: msg("Type into its tabs"),
  read_tabs: msg("Read its tabs"),
  read_output: msg("Read its tabs' output"),
  read_audio: msg("Read your voice notes"),
  network: msg("Network & mesh access"),
  subprocess: msg("Run allowed local tools"),
  secrets: msg("Use its own secret store"),
  analytics: msg("Read this machine's usage analytics"),
  manage_crons: msg("Schedule recurring tasks"),
  admin: msg("Full control"),
  chat_backend: msg("Drive a chat tab"),
  chat_preprocessor: msg("Augment your messages"),
};

export function capabilityLabel(id: string): string {
  const known = CAPABILITY_LABELS[id];
  return known ? t(known) : id;
}
