import type { CSSProperties } from "react";
import { ChevronDown } from "lucide-react";
import { MachineOption } from "../../../../src/components/WebPeerPicker/WebPeerPicker";
import "../../../../src/components/WebPeerPicker/machineSwitcher.css";
import { MachineGlyph } from "../../../../src/components/shared/MachineGlyph";
import { MachineThisBadge } from "../../../../src/components/shared/MachineRow";
import type { MachineIdentity } from "../../../../src/lib/machineIdentity";
import { DEFAULT_THEME } from "../../../../src/lib/themeCss";
import { defineSpecimen } from "../types";

// Names full of descenders (g j p q y) and accents: the glyphs the menu used to clip at the bottom.
const MACHINES: { name: string; identity: MachineIdentity; status: string; working?: number; local?: boolean; online: boolean; icon?: "dot" | "moon" | "dots" }[] = [
  { name: "BLACKSTAR", identity: { kind: "laptop" }, status: "online", working: 2, local: true, online: true },
  { name: "pygmy-jaguar", identity: { kind: "desktop" }, status: "online", online: true },
  { name: "Ångström gq", identity: { kind: "server" }, status: "syncing quietly", online: true, icon: "dots" },
  { name: "typography rig", identity: { kind: "desktop" }, status: "asleep, wakes on query", online: false, icon: "moon" },
  { name: "jqpy phone", identity: { kind: "phone" }, status: "offline · last seen yesterday", online: false },
];

function Switcher({ scale }: { scale: number }) {
  const local = MACHINES[0];
  return <div className="grid w-80 content-start gap-2" style={{ zoom: scale } as CSSProperties}>
    {/* The title bar sets line-height: 1 on the trigger, the tightest box a label sits in. */}
    <div className="ct-titlebar-machine grid content-start gap-2">
    <button type="button" aria-label="Machine: pygmy-jaguar" aria-expanded="true" className="ct-bar-pill ct-machine-switcher justify-self-start">
      <MachineGlyph {...MACHINES[1].identity} tone="var(--ct-muted-fg)" />
      <span className="ct-machine-switcher__label min-w-0 truncate">pygmy-jaguar</span>
      <ChevronDown size={12} className="ct-machine-switcher__chevron shrink-0 opacity-60" aria-hidden="true" />
    </button>
    <button type="button" aria-label={`Machine: ${local.name}`} className="ct-bar-pill ct-machine-switcher justify-self-start">
      <MachineGlyph {...local.identity} tone="var(--ct-muted-fg)" />
      <span className="ct-machine-switcher__label min-w-0 truncate">{local.name}</span>
      <MachineThisBadge className="ct-machine-switcher__this" />
      <ChevronDown size={12} className="ct-machine-switcher__chevron shrink-0 opacity-60" aria-hidden="true" />
    </button>
    </div>
    <div className="ct-menu ct-menu--opaque ct-machine-list">
      <div role="listbox" aria-label="Machines">
        {MACHINES.map((machine, index) => <MachineOption key={machine.name} name={machine.name} identity={machine.identity}
          status={machine.status} statusIcon={machine.icon} working={machine.working ?? 0} local={machine.local}
          online={machine.online} selected={index === 1} viewer={DEFAULT_THEME} onSelect={() => {}} />)}
      </div>
    </div>
  </div>;
}

export default defineSpecimen({
  id: "machine-switcher",
  title: "Machine switcher menu",
  category: "Mesh",
  where: "src/components/WebPeerPicker/WebPeerPicker.tsx",
  stage: "wide",
  Component: Switcher,
  states: [
    { id: "100", label: "Descenders at 100%", props: { scale: 1 } },
    { id: "125", label: "Descenders at 125%", props: { scale: 1.25 } },
    { id: "150", label: "Descenders at 150%", props: { scale: 1.5 } },
  ],
});
