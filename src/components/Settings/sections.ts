import {
  UserRound,
  Sliders,
  Bell,
  Bot,
  KeyRound,
  FileText,
  Info,
  BookOpen,
  Workflow,
  Network,
  type LucideIcon,
} from "lucide-react";
import type { HelpSettingsTarget } from "../../help/types";
import { msg, t } from "../../i18n";

export type SectionId =
  | "account"
  | "general"
  | "mesh"
  | "notifications"
  | "agents"
  | "secrets"
  | "jobs"
  | "logs"
  | "guide"
  | "about";

export interface SettingsSection {
  id: SectionId;
  label: string;
  desc: string;
  icon: LucideIcon;
}

export const SECTION_ICONS: Record<SectionId, LucideIcon> = {
  account: UserRound,
  general: Sliders,
  mesh: Network,
  notifications: Bell,
  agents: Bot,
  secrets: KeyRound,
  jobs: Workflow,
  logs: FileText,
  guide: BookOpen,
  about: Info,
};

// The curated, user-facing nav list — order is the order shown in the menu and panel.
export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: "account", label: msg("Account"), desc: msg("Sign in and manage your identity"), icon: SECTION_ICONS.account },
  { id: "general", label: msg("General"), desc: msg("Theme, fonts and shortcuts"), icon: SECTION_ICONS.general },
  { id: "mesh", label: msg("Mesh"), desc: msg("Manage your machines"), icon: SECTION_ICONS.mesh },
  { id: "notifications", label: msg("Notifications"), desc: msg("Alerts, sound and routing"), icon: SECTION_ICONS.notifications },
  { id: "agents", label: msg("Agents"), desc: msg("Defaults and access per agent"), icon: SECTION_ICONS.agents },
  { id: "secrets", label: msg("Secrets"), desc: msg("Secret store, backend, and vault access"), icon: SECTION_ICONS.secrets },
  { id: "jobs", label: msg("Jobs"), desc: msg("Crons and Blueprints on this machine"), icon: SECTION_ICONS.jobs },
  { id: "logs", label: msg("Logs"), desc: msg("Live app diagnostics"), icon: SECTION_ICONS.logs },
  { id: "guide", label: msg("Guide"), desc: msg("What Domios is and how to work with it"), icon: SECTION_ICONS.guide },
  { id: "about", label: msg("About"), desc: msg("Version and updates"), icon: SECTION_ICONS.about },
];

export function sectionTitle(id: SectionId): string {
  const label = SETTINGS_SECTIONS.find((s) => s.id === id)?.label;
  return label ? t(label) : id;
}

export type SettingsCardAnchorId = "supporter-agent" | "telegram-bridge" | "subscription-plans" | "team-channels" | "provider-accounts" | "chat-wallpaper";

export interface SettingsCardRoute {
  section: SectionId;
  card: SettingsCardAnchorId;
}

/** Links straight to one card inside a section. */
export type CardLinkId = "messengers" | "plans" | "team-channels" | "chat-wallpaper" | "appearance-lab";
export type SettingsLinkId = SectionId | CardLinkId | `accounts:${string}`;

export interface SettingsLinkRoute {
  section: SectionId;
  card?: SettingsCardAnchorId;
  providerId?:string;
}

const CARD_ROUTES: Record<CardLinkId, SettingsLinkRoute> = {
  messengers: { section: "general", card: "telegram-bridge" },
  plans: { section: "account", card: "subscription-plans" },
  "team-channels": { section: "agents", card: "team-channels" },
  "chat-wallpaper": { section: "general", card: "chat-wallpaper" },
  "appearance-lab": { section: "general" },
};

const own = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

export function isSettingsLinkId(id: string): id is SettingsLinkId {
  return own(CARD_ROUTES, id) || own(SECTION_ICONS, id) || /^accounts:[a-z0-9][a-z0-9._-]{0,127}$/.test(id);
}

export function resolveSettingsLink(id: SettingsLinkId | undefined): SettingsLinkRoute | undefined {
  if (!id) return undefined;
  if(id.startsWith("accounts:") && isSettingsLinkId(id))return {section:"agents",providerId:id.slice("accounts:".length),card:"provider-accounts"};
  return own(CARD_ROUTES, id) ? CARD_ROUTES[id as CardLinkId] : { section: id as SectionId };
}

const HELP_SETTINGS_ROUTES: Record<HelpSettingsTarget, SettingsCardRoute> = {
  "supporter-agent": { section: "agents", card: "supporter-agent" },
  "telegram-bridge": { section: "general", card: "telegram-bridge" },
};

export function settingsRouteForHelpTarget(target: HelpSettingsTarget): SettingsCardRoute {
  return HELP_SETTINGS_ROUTES[target];
}
