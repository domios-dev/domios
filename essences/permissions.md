# Permissions: who authorizes what

Domios keeps execution access, role authority, plugin grants, folder trust and model classification distinct. This contract states their confirmed boundaries; the [orchestration contract](orchestration.md) owns task and Team authority, and the [core](core.md) names the services that enforce them.

## Agent execution access

Every Domios agent launches with full machine access by default, using its provider's unattended permission-bypass capability. Only Neighbors concierge authority, an explicit sandbox request, or an owner-set or inherited confinement ceiling can constrain a launch. Execution intent governs plan and report authority independently of the OS sandbox. A launch may explicitly request read-only or workspace-write confinement; restore never widens its saved policy. Unavailable or redirected recorded writable roots are dropped with a warning; host-owned cache directories may be recreated at the recorded path. Read-only confinement and the working root remain unchanged. Delegation never exceeds an explicit ceiling: a spawn whose caller tab has a recorded sandbox, or that runs while the owner sets `agent.sandbox_ceiling`, must request that sandbox or a narrower one, and omitting `--sandbox` counts as full access; a delegated workspace-write launch must start inside the confined caller's writable roots, and a confined caller cannot delegate to a mesh peer. Restore and restart keep the policy recorded at launch. The `agent.full_access` setting is removed; no onboarding access choice gates a launch.

Without full access, a model whose provider declares no unattended permission mode receives launch-scoped grants for its role's Domios commands. Launching an Orchestrator or Planner on such a model is refused before tab creation, with the model named; Team pairing checks both members first. Provider capabilities determine this behavior, not provider identity.

Host file and terminal bridges honor the tab's recorded launch access: full access permits workspace writes and command creation without another prompt. Workspace-write access permits workspace writes, but refuses host command creation because host children do not inherit equivalent filesystem and network confinement; session grants cannot override that refusal. Read-only access refuses both writes and command creation. Bridge size, path, credential-store, command and working-directory bounds apply before any policy allowance or approval. Prompting tabs offer Allow once, Allow for this session and Reject; session grants are separate for writes, commands and sensitive reads, and end on runtime restart or session rebinding. Tab auto-confirm answers bridge prompts with Allow once and never creates a session grant.

Command and tool permission prompts follow the tab's own permission policy. At an agent's launch or during a cron run, a prompt offering provider-declared options may be answered by one confident model choice of a declared option under the [Supporter prompt-answer rule](supporter-agent.md#provider-declared-prompt-answers); otherwise a model observation never approves it. Notification audience controls who is alerted, not execution access.

## Operator and role authority

Execution access is separate from authority over Teams, plans, tasks and reports. A role or task grants its defined scope through the [orchestration contract](orchestration.md); a provider execution mode does not confer another role. An agent cannot claim the owner's identity merely by supplying a command or request field. Human confirmation and agent role checks remain distinct at the operation that requires them.

API and local-socket callers from tabs authenticate with credentials bound to their current launch. Tab close, launch or bound-session replacement, and daemon restart end that credential's authority. A supplied tab id or omitted caller field cannot impersonate another tab or select the human path. The owner Web UI and internal host services retain a separate host credential; trusted owner context selection remains subject to the operation's existing checks. These credentials govern API identity and do not replace execution-access policy or OS confinement. Launch credential handoff protects against other OS users and harness environment scrubbing. An actor with write access to the daemon data directory is owner-equivalent and outside this protection, including same-user or root rename and mount operations.

The owner can close a shared tab through an authenticated same-account Mesh link with Full access. The owning daemon applies its local owner close rules and confirmations. Remote creator authority requires stored creation ownership. A signed agent matches both its peer and controller tab, while its paired machine matches the peer. A plan-dispatched Worker's controller is its origin Orchestrator. Foreign creators and released ownership fail this check. Coordinator protection and unfinished-work guards apply to creator closure.

## Folder trust and provenance

Trust in a directory authorizes the provider-declared folder-trust response, not blanket approval of future commands. It is established by the existing deterministic policy: host-recorded provenance, shared trust, or a live same-provider tab with a verified session in the exact canonical directory. At an agent's launch or during a cron run, the provider-declared folder-trust option may also be chosen under the [Supporter prompt-answer rule](supporter-agent.md#provider-declared-prompt-answers). Otherwise, uncovered folder trust requires owner attention.

Hidden memory workers trust their daemon-owned folder. Crons trust the folder chosen by the owner when the schedule was created. Provenance covers that exact directory; an arbitrary supplied path or model verdict cannot create it. This provenance handling is merged for 1.12.4, in rollout.

## Plugin grants and integration consent

Plugins declare capabilities and permissions. The host registers only capabilities it supports, and declared permissions bound access to local files, subprocesses, network hosts and secrets. A plugin update cannot supply host behavior absent from the installed app. Plugin confinement and official-channel provenance remain under the [plugin-host contract](core.md#core:plugin-host).

Plugin actions that require a missing sensitive grant show a host-owned consent
prompt naming the plugin and access, with Allow and Not now. Allow persists the
same decision as CLI configuration, applies it and retries the refused action
once. Each approved grant delivers one permission-change lifecycle event to its
own plugin, after application and only while the grant remains allowed. Install
and update events let a plugin initialize itself; action events are informational
and leave activation to the original action's retry. Refusals and revocations do
not deliver approval events. Core never selects a plugin-specific Enable action. UI installation and updates ask once for each new sensitive permission;
Not now is retained. Plugin settings list declared sensitive permissions with
allowed states and reversible toggles beside network access. Extra network hosts
use the same explicit consent boundary and remain exact-host grants.

A declared local recording trigger requires explicit consent in the local owner UI.
The host retains that decision by plugin identity across updates and restarts.
System trust, development access, and a manifest request do not supply it. The plugin may list
sanitized recording input identities, choose its devices and read only its own
machine-local saved selection through the granted host capability. The host
validates the declared input and owns recipient selection; the plugin can inspect
its own sanitized status and arm or disable its trigger without raw input, audio,
or authority to
send to arbitrary tabs. START freezes an authenticated ready recipient and one
capture generation. A closed explicit choice remains stale; General resolves only
at START when no explicit choice exists. Cancellation, device loss, revocation and
unload invalidate capture authority. Successful typed transcription enters the
ordinary owner voice pipeline once, with exact recipient identity checked again
before admission and handoff. Unsupported capture surfaces refuse the operation.

Plugin setup guidance is data. A helper asks the owner what to change and uses the existing permission-gated configuration path only after confirmation. Global provider integrations may be inspected without mutation; installing or repairing them requires explicit user consent. Domios changes only entries it owns and provides a reversible restore path. Only the machine-owner instance reclaims unused launch profiles, preserving provider trust first. Live profiles and unknown foreign instances are kept; a registered foreign instance is reclaimable only while its exclusive lifetime lock is held. One-time legacy cleanup matches only generated filenames, keeps live tabs and reports counts to the owner.

## Browser upload folders

Only the owner can add or remove persisted upload folders for a named Browser profile, through Settings or the owner-authenticated configuration CLI/API. Agent, peer and relayed credentials cannot widen or revoke this authority, including requests forwarded back to the same machine. Config snapshot commits preserve the current grants; stale owner grant edits are refused. Relative upload paths resolve inside the calling agent's pad; absolute paths may also select files beneath a folder granted to the active profile. Nested files retain the same path, link and file-pinning protections and file-count bound. The upload activity names the granting folder. Platforms without secure admission refuse uploads.

## Supporter classification

The [Supporter Agent](supporter-agent.md) names a state or ranks a candidate. Its output cannot grant execution access, folder trust, plugin permissions, operator authority or session ownership. Deterministic evidence and the applicable permission policy authorize the resulting operation. Connecting an adapter does not broaden any grant.

```map
anchors:
  - core:agents-and-providers
  - core:plugin-host
  - core:host-state
  - core:supporter-agent
  - capability:agent-providers
  - capability:provider-integrations
  - capability:plugins-and-channels
  - capability:teams-and-roles
```
