---
name: github-release
description: >-
  Prepare, dry-run, monitor and publish Domios releases; debug release workflows,
  shared full/headless packaging, signing, artifact readback and the updater mirror.
---

# Domios release

## Keep this skill useful

Update this skill when release work reveals a verified, reusable constraint or a missing
procedure. Put the lesson in its existing section, replace superseded guidance and remove
duplicates in the same edit. Keep commands, prerequisites, failure boundaries and observable
pass conditions. Run IDs, candidate SHAs, timings, temporary workarounds and incident narratives
belong in the release handoff or plan evidence. Do not append a new troubleshooting story for
each failed run. An untested proposal must not become an established recipe.

## Authority and prerequisites

- Publication, tags, version bumps, installation and production restart require owner GO.
  Dry-run authorization does not authorize shipping. Never move a published tag, overwrite a
  published version with rebuilt bytes or force-push master. Failed tests may use only the explicit
  owner test waiver below; all other failed gates refuse publication.
- Use the exact reviewed committed candidate. Real-merge lanes; never reconstruct their tree
  by copying patches. Exclude unrelated dirty files. Record workflow-ref SHA separately from
  application `source_ref` SHA when they differ.
- Use hosted defaults or the authorized self-hosted fleet. Honor physical-machine exclusions for every job,
  including preparation/tests and that machine's WSL/VM runners. Verify eligible labels and
  actual job runner names through the runners/jobs REST APIs. Do not change labels, repository
  variables or shared routing to evade an exclusion. An online registration never overrides a physical-machine exclusion.
- Read [gates](../gates/SKILL.md) before qualification, [build](../build/SKILL.md) for build and
  install verbs, [build-machine](../build-machine/SKILL.md) for runner/image recovery, and
  [release-signing](../release-signing/SKILL.md) before credential changes. A busy build gateway
  is a refusal unless intentional waiting was explicitly authorized.
- Keep PROD 7685 untouched. Native builds, suites and installs follow the assigned machine and
  checkout ownership. Do not stop another owner's process or replace installed files manually.

## From the owner's word to an updated fleet

The owner's one-word release order ("релизьте") is the publication GO for the next application
version. It authorizes every `gh` write the release needs from then on; never send the owner to the
GitHub UI. The documented path is one command, run from the reviewed candidate checkout:

```bash
bash build.sh release-train --dry-run                    # stage plan and refusals, no writes
bash build.sh release-train [--version X.Y.Z]            # release GO: run or resume up to a green release PR
bash build.sh release-train --publish [--version X.Y.Z]  # the owner's word: merge, approve, publish, verify, fleet
                                                       # add --keep-local when the owner wants this machine left as is
```

Without `--publish` the train stops (exit 0) before the merge and the `release-publish` approval and
says it awaits the owner's publication GO; pass `--publish` only with that word. A run started with
`--publish` from the beginning goes straight through.

The version defaults to package.json, or its next patch once that version is published and its train
report is complete (verify, develop and fleet still belong to a just-published version). The checks
stage waits until every required check has reported before watching them. Stages:
merge `origin/master` into the release line when it is not an ancestor (master requires an up-to-date
release PR and the previous release's merge commit exists only there; a conflict stops the train) ->
preflight (clean tree, unpublished version, gh as `rollacode`, an English `## [X.Y.Z]` CHANGELOG
section, runner load, then `build.sh release-preflight` once per candidate before any write; the bump
commit inherits its parent's pass) -> route each release selector to its self-hosted runner or hosted image
-> version bump and sync (one commit) -> fast-forward push of `release/next`
-> wait for its exact-SHA push CI -> open the release PR with its complete generated body -> wait for
the required checks -> `gh pr merge --merge --admin --match-head-commit <head>` -> find the master
push release run -> verify it is that push and approve the single `release-publish` deployment ->
wait for publication -> verify the public release, `releases/latest`, served `domios-latest*.json` and
the closure boundary (`check-release-closure.mjs` over the records `release-served-metadata.mjs` minted)
-> confirm fixed issues closed -> sync develop through the master -> develop merge PR
(`release: sync develop with the published Domios X.Y.Z`, `gh pr merge --merge --admin`) ->
`domios update install --auto` on every reachable mesh peer (an install whose reply the peer's restart
cuts is judged by the version the peer reports afterwards, never reinstalled) -> report in
`<git-common-dir>/release-train/vX.Y.Z.md`. The local machine updates last. The train records
"local update handed off", starts the local install and exits, because that update restarts its host
and cuts the install's reply. Domios then reports the lost command. Re-issuing the same command (the
lost-command resume) confirms the local version and writes the complete report, which ends the train.

Every run re-reads git, GitHub and the fleet, judges each stage from that state alone
(`scripts/release-train-stages.mjs`) and executes only the first unfinished one, so a rerun after
any failure resumes there; push, PR creation, merge and approval are never repeated once GitHub shows
them. A refused stage stops with its reason: fix the cause and rerun, never hand-finish a stage.
A fix after the release PR's checks failed is a new candidate: commit it on the release line and rerun.
Before pushing, the train closes that PR (it never touches a green one) and opens a fresh PR with the
new body once the new push CI passes. Closed PRs never count as the release's PR.
A daemon restart loses the train's running command; Domios reports the loss to the tab owner. Re-issuing
the same command on that report is a resume, not a manual step; any other rerun is logged as manual.
Runner routing: `scripts/release-runner-preferences.json` names each release selector's preferred
self-hosted labels, so a selector routed hosted earlier returns to them. A selector stays or returns
self-hosted when a matching runner is online and idle per the GitHub runners API, which decides
whether a job can run; its `host-<machine>` mesh peer only samples load, read with `domios machine-load
--mesh PEER`. A sample under the free memory and CPU limits, or no sample at all ("load unverified": the
peer is off the mesh or runs a Domios without that command), keeps self-hosted. An offline or busy runner or a sampled host
over the limit routes to the hosted image. The route stage writes only variables whose value differs and logs each restore command
(`bash scripts/check-release-runners.sh` reports the same decision). Hosted is always a working
fallback: packaging job timeouts fit a cold hosted build.

- Never edit the release PR (title, body, base) after its checks are green: an edit reruns the
  body-reading Release qualification. Write the complete body at creation.
- Public PR, release-note and issue text never carries the owner's chat. Paraphrase in English;
  `release_issue_contract.py public-text`, the release PR check and `sync-release-notes.mjs` refuse
  Cyrillic text with that rule.

## Public repository policy

Follow [the public repository handoff](../../../docs/release/public-repo.md) before enabling public Actions.
Only owner pushes to `release/next` qualify and package unattended in the `release-build` environment
(branch policies `release/next` and `master`, no required reviewers). Application publication has
exactly one path: the master merge push of the owner release PR, gated by a single owner approval in
the `release-publish` environment (required reviewer `rollacode`, branch policies `master` and
`release/next`). Dispatches never publish an application: `release.yml` dispatches are
dry runs of the dispatching release head and `release-publish.yml` only rehearses. Every PR uses
hosted, secret-free checks. The trusted organization runner group must restrict every acquiring
workflow to explicit reviewed release branch refs; unrestricted repository runners are forbidden.

### Release environments and single publish gate

Release workflows split into two protected environments, provisioned and read back through
`.github/admin/release-environments.sh` (rollback: `.github/admin/release-environments-rollback.sh`):

- **`release-build`** (no required reviewers, `can_admins_bypass=false`, custom branch policy
  `release/next` and `master`): holds signing credentials and is used by all build, signing,
  credential preflight, dry-run packaging, hidden qualification draft preparation,
  warning reporting, rehearsal (`release-publish.yml`), and strictly post-gate
  follow-up jobs (`release-cloud-image.yml`, `plugin-release.yml:publish_core_channel`). A `release/next`
  push runs start to end with zero `pending_deployments` approvals.
- **`release-publish`** (required reviewer `rollacode`, `can_admins_bypass=false`, custom branch
  policy `master` and `release/next`): gates ONLY the single entry job of each public publication
  path — `release-manifest-validate.yml:validate` (app release on `master`), `frontend-release.yml:publish`
  (frontend-only release), `plugin-release.yml:publish` (plugin release on `master`), and
  `publish-plugin-sdk.yml:publish` (npm SDK release on `release/next`). Because GitHub evaluates
  `required_reviewers` per job, keeping one `release-publish` job per publication path ensures
  strictly one owner gate per release.

CI pending with no jobs = an older run is waiting on `release-publish` approval; `release-queue.yml` cancels it on push (`scripts/release-queue.mjs`; a run that completed before the cancel counts as done, any other error fails).

- **Publication** (the master merge of the release PR and its `release-publish` gate) requires the
  owner's explicit GO for each release, given in the agent chat. With that GO the agent drives the
  release to the end itself through `build.sh release-train`, which issues these `gh` commands (release
  PR merge, the `release-publish` approval, readback); never send the owner to the GitHub UI. After
  verifying the run's event (`push`), branch (`master`), and exact head SHA, approve the single
  `release-publish` deployment and read it back:

  ```bash
  gh api repos/domios-dev/domios/actions/runs/RUN_ID/pending_deployments
  GH_TOKEN="$(gh auth token --user rollacode)" gh api --method POST \
    repos/domios-dev/domios/actions/runs/RUN_ID/pending_deployments \
    -F 'environment_ids[]=ENV_ID' -f state=approved -f comment="Owner GO publish vX.Y.Z (SHA)"
  gh api repos/domios-dev/domios/actions/runs/RUN_ID/approvals
  ```

## Choose the release kind

| Kind | Procedure |
|---|---|
| Application | Rust/CLI/native changes require the application graph, including bundled frontend. |
| Frontend only | Follow [frontend release](../../../scripts/frontend-release/README.md); no native build. |
| Official plugin | Independent plugin version/tag and `plugin-release.yml`; no app version bump. |

Application and frontend versions share one increasing sequence. An incompatible frontend wire
change updates `API_VERSION`, the bundled API range and `frontend-release-contract.json` together.
For frontend-only releases, change the frontend contract version; do not change Rust or app version
files, which select an application release. Frontend discovery is separate from app `latest`.

For a plugin release, start the owner-only branch `release/plugin-<id>` at current
master. Real-merge the reviewed plugin lane there and run
`node scripts/release-plugin.mjs bump <id> <version>`. Set `--min-codeterm` only
when the plugin needs a new host capability. Open the owner PR directly into
master. The required **Release qualification** job checks the exact master diff
and whitespace, then runs `release-plugin.mjs check <tag>` and
`check-plugin.mjs <id>` on hosted Ubuntu. The diff may contain only that
plugin's directory, its one entry in `plugins/channel.json` and shared fixtures
explicitly assigned to the plugin. Other changes require the full
`release/next` path. **PR result** verifies that the full PR jobs were skipped
for the plugin branch; both contexts are required by the existing master ruleset.

Merge the checked PR into master using a merge commit. Real-merge that master
commit into develop and verify ancestry on the remote before publishing. With
publication GO, tag that exact master commit `plugin-<id>-v<version>` and dispatch
`plugin-release.yml` on master with `tag=plugin-<id>-v<version>`. The workflow
requires the owner actor, the tag at the dispatched master SHA, develop ancestry
and one owner approval in the `release-publish` environment. Verify the public release and channel
before confirming the installed version through `domios plugin update-system`.
Tag pushes do not publish. The dispatch's `publish_core_channel` job runs `scripts/publish-core-channel.mjs`, which uploads the whole
`plugins/` tree as `codeterm-core.tar.gz` (+ `.sha256`, `.source-commit`) to the public
`domios-dev/domios` release `codeterm-core-latest` with `GITHUB_TOKEN`, skips an older master
commit, and verifies the anonymous download. Every install refreshes `codeterm-core` from there.
For 1.19 only, a marked transition step publishes the same archive to `rollacode/codeterm-releases`
for 1.18.x clients.

For public README-only updates, start the owner-only `release/docs` branch from
current master and open a PR into master. The hosted **Release qualification**
checks the exact diff, whitespace, public privacy and local image references.
Only `README.md` and regular PNG, JPEG, GIF or WebP images directly under
`docs/readme/` qualify. **PR result** requires the broad PR jobs to be skipped.
Merge after both required statuses pass. The docs route has no app or plugin
publication, and changes outside its scope follow `release/next`.

Application publication also publishes the verified source commit's core channel after public
updater verification, under the same channel concurrency lock as standalone plugin releases.
If the public channel is absent, recover it with `node scripts/release-plugin.mjs check`, then
`node scripts/publish-core-channel.mjs publish <verified-source-sha> domios-dev/domios` from that
source checkout with publication GO. Retain embedded plugin versions and verify the anonymous
archive checksum, source-commit receipt and client `domios update check --force` result.

## Application train

| Branch | Purpose |
|---|---|
| `develop` | Integration through reviewed real merges. |
| `release/next` | Reusable owner-created branch. Its push owns full CI and retained signed dry-run packaging for the version in package.json. |
| `master` | Admin merges the green release PR here to publish its retained artifacts. |
| `ci/*` | Reviewed non-publishing candidate refs for diagnostics. |

Before preparing a release, refresh the bundled team floor with
`node scripts/sync-builtin-teams.mjs <40-hex-domios-teams-commit>`. Review and commit
the snapshot and its `SOURCE_COMMIT` receipt; edit teams in `domios-dev/domios-teams`,
then sync them here. Never hand-edit the bundled snapshot.

1. Record the candidate, included lanes, fixed/deferred issues and evidence in the release PR
   description (not a file). Review changed commands/docs and remove obsolete callers.
2. Before a release-branch push, qualify the exact committed release head in canonical using
   the gates skill. `build.sh check` is not release qualification. Required live evidence includes
   the [core journeys](../../../evals/core-journeys/README.md) that the release diff selects
   (unselected ones recorded as not run, owner waivers as accepted risk; the gates skill's
   Release section owns the procedure) and
   [upgrade restore](../../../evals/upgrade-restore/README.md), with isolated named instances,
   their documented commands, passing evidence contracts and real startup/restore results.
   Source fixtures or capture/import alone do not replace these gates.
   **J5 Neighbors** is required only when Neighbors' own behavior changed. Shared chat or
   provider changes do not select it. If the diff selects it only through mechanical edits
   (renames, signature or import updates, tests), skip it under this owner rule: pass the rule
   as `--waiver`, and record J5 as not run in the release PR, never as a pass.
   When Neighbors' behavior changed, release clearance additionally requires the
   [J5 two-peer journey](../../../evals/core-journeys/NEIGHBORS.md) on both Windows
   (BLACKSTAR named QA peers) and macOS (qualified named QA peers on air/eight).
   Each platform must prove `read_only`, `folder` and `full`: a fresh question,
   using the incident's Codex runtime provider/model (a Claude control cannot
   replace its sandbox coverage),
   a host-created concierge's trusted linked answer, the friend's received answer,
   delivered receipts and the friend page returning to idle. Retain the Browser
   evidence alongside the API run and check its evidence contract. Missing, failed,
   unrun or API-only platform rows do not clear J5. Preserve the pre-fix Windows
   `read_only` failure separately from the post-fix pass; never replay its payload.
3. With version-bump GO, create the release branch from reviewed develop. Edit package.json's
   version, run `npm run sync:versions`, refresh the workspace lockfile offline, then run
   `npm run check:versions` and `node scripts/check-release-locks.mjs`. Commit the complete bump;
   plugin versions remain independent. Run `build.sh release-preflight` as a seconds-long local
   sanity check on that committed head and `git diff --check`. The exact release SHA's CI
   qualification is the one broad release gate; do not repeat its suites locally.
   Keep the release branch separate from moving `develop`. Commit release fixes on that line,
   then real-merge the release into `develop`; never pull unrelated dev work into the release.
   The owner creates `release/next` at the reviewed, versioned candidate. Verify the runner policy
   before requesting builds. Push subsequent candidate fixes to `release/next` and wait for
   its exact-SHA tests.yml push run to finish green, including full CI, qualification and the
   reusable release.yml dry run (`dry_run=true`, `mirror=false`). A newer push cancels the previous
   run through the release-push concurrency group. Only then open or refresh the PR into master.
   For the same-repository owner full release PR from `release/next` to `master`, include
   `[domios-full-release]` in the initial title, for example
   `release: publish Domios 1.22.1 [domios-full-release]`. Use the marker exclusively for that route.
   It skips CodeRabbit automatic review from opening. Create the PR with its complete body.
   Every PR uses hosted light checks (**PR result**); the master PR also requires **Release
   qualification**, a read-only `release-pr.yml` job that verifies the current head's owner push run
   and its unexpired receipts. Only a PR whose base is master emits that context, so a develop PR or
   a diagnostic on the same head cannot satisfy it; a base retarget reruns it.
   Missing, failed or superseded evidence fails this check; refresh it after a green push run.
   With publication GO, an admin merges the green PR with a merge commit. Master must carry the
   qualified head tree. Its push selects the completed green tests.yml push run for the exact
   release head, branch, repository and owner, then pins qualification and retained packaging
   to that `promote_run_id`. The master merge commit is never built. Protected `release-build` / `release-publish` environments,
   manifest validation and the publication switch remain required.
   After publication, synchronize develop through an admin-owned merge PR; workflows
   never push master/develop with GITHUB_TOKEN.
   Fast checks own
   frontend production/typechecking and static/plugin/TS suites. The Rust tier owns the Linux
   full suite, native macOS/Windows subsets, embeddings and workspace Clippy, including the CLI.
   `scripts/ci-qualification.mjs check <40-hex-sha>` verifies a green trusted tests run,
   its current attempt, every required job and the executed Rust receipts. Missing, expired,
   skipped or foreign evidence refuses release preparation and publication. Qualification
   artifacts expire after three days; qualify the exact SHA again if needed. Equal trees
   or ancestor receipts never qualify another SHA. Local focused fixes do not replace CI
   evidence; do not rerun identical suites in the release graph.
4. Verify configured runner selectors with `bash scripts/check-release-runners.sh` and
   credential preflight through `release-credentials.yml`. The local check needs the owner's
   gh login: it skips private-runner discovery for hosted images and requires, per self-hosted
   array, one online idle runner on a host without foreign memory/CPU load; it exits 1 and names
   the hosted image for every other selector, which the release train routes there. It does not
   prove hosted capacity or signing; completed Actions jobs do. Confirm the intended version is unpublished.
   **Initial setup or workflow-list change:** after the owner creates `release/next`, the release
   Orchestrator uses standing owner permission to apply the reviewed
   [runner-group payload](../../../.github/admin/runner-group-policy.json) to `domios-trusted`
   after the release owner reconciles any drift identified by the readback.
   GitHub requires the exact ref to exist when applying the PATCH. Before each release, read back
   the exact refs, selected repository grant, fleet and absence of repository runners using
   [the runner policy procedure](../../../docs/release/public-repo.md#runner-isolation-is-a-publicization-prerequisite).
   Keep `restricted_to_workflows=true` and cover all workflows that can select a `vars.*` runner.
   The reviewed PATCH omits `visibility` to preserve the repository grant. Recreating the branch
   for a new version uses the same policy. Confirm runner assignment on the new push.
   Do not manually create `vX.Y.Z`; release.yml owns tag creation and promotion.
5. The final manifest job requires all builds and test gates, publishes and verifies served
   bytes after the admin merge starts promotion. The owner merges with
   `gh pr merge <n> --merge --admin --match-head-commit <head>` (never squash or rebase): `--admin`
   uses only the owner's update bypass, while the master required checks have no bypass actor. Merge within
   three days of the green run: its qualification artifact expires after that. Synchronize develop
   through an admin merge PR. After verified publication and synchronization, confirm the remote
   release tip is the merged source and no release jobs are active. The owner deletes
   `release/next` and recreates it for the next reviewed, versioned candidate. Clean up merged lane
   branches only after checking their ancestry and worktrees using the lane-cleanup skill.
   A later correction takes a new package version.

## Owner waiver for defective tests

When the owner judges failed tests defective, the owner may publish that run's existing
hidden draft without rerunning the full qualification. Put exactly one field on its own
line in the owner release PR body, using the exact Actions job names (including matrix suffixes):

```text
Release-Test-Waiver: {"run_id":"123456789","jobs":["Fast checks / ts unit (1/4)","Rust tests / rust platform (Windows)"]}
```

This is an explicit release decision. The owner names only failed test jobs. A green job,
unknown job, build/sign job, duplicate name, different run ID, newer superseding run,
cancellation or expired evidence refuses admission. Waivable jobs are TS unit/Vitest,
plugin tests, script test contracts and the Rust full/platform/embeddings suites. A mixed
job qualifies only when its failed steps are the test steps: compilation, formatting,
generated-bundle checks, setup, receipt storage and cleanup failures cannot be waived.

Admission reads the hidden draft through the authenticated releases list; the by-tag endpoint
never returns drafts. Admission checks the exact completed owner tests.yml push run directly because its normal
qualification receipt may be skipped. It derives only the fixed test reporting consequences:
CI result, Rust test receipts, Rust warning report and qualification receipt. A report must
fail only in its known dependency-check step; the warning log must prove no missing
collections and incomplete collections only from the explicitly waived Rust tests. Any
unrelated or unverifiable aggregate failure refuses. The owner never lists these reports.

All six platform build/sign job groups must succeed.
The own-run draft must already be hidden and complete, bind the exact SHA/run, and contain
every platform's `qualification-<platform>.json` receipt and assets matching its SHA256/size inventory. The
waiver path has no missing-draft upload fallback. Evidence expires after three days.
A master publication retry may continue after the draft became public only when its retained
release-admission.json proves the identical source, run/attempt and waiver; PR admission still
requires a hidden draft.
The normal rollacode actor, `release-publish` approval, owner publication GO and exact
master/head tree equality remain mandatory. PR qualification, master admission and each
publication recheck apply the same waiver; removing the field restores green-only admission.

Publication uploads release-admission.json with the named tests and derived reporting
consequences, adds a visible Owner test waiver section to the release notes, and carries
the waiver into both manifest verification records and issue-closure-boundary.json. Public
issue closure comments name the run and waived jobs. Fix the defective tests on the next
version's line; do not change this qualified head or mix runs' assets.

## PR CI tiers

All PRs into develop, including forks and Dependabot, use tests-side.yml (never on `edited`: no job
reads the title or body, so an edit neither restarts it nor resets PR result; a base retarget reruns
only through a push or reopen):
repository guards, fmt-check, TS static/unit/Vitest, plugin bundles/tests and
one cargo check --workspace --all-targets --locked. Every job defaults to
ubuntu-24.04 with read-only permissions and no repository/environment secrets.
Compilation uses hosted sccache; forks require no private store access.
PR result requires every light job to succeed. No Rust suites, qualification
receipt or packaging run on this path. Require that aggregate in develop's
rules as an owner operation and inspect the first Dependabot run's actual
runners after merge. Release PRs into master use the same hosted light checks plus the read-only
Release qualification job in release-pr.yml. Other master PRs fail admission. tests.yml owns only
release pushes (CI result) and owner diagnostics (CI diagnostic result); neither name is a merge
gate, and no PR calls privileged reusable jobs. The Docker archive smoke is an owner dispatch from
release/next, never a PR job.
See [CI admission](../../../docs/release/ci.md).

## Dry runs and narrow diagnostics

Inspect the actual workflow inputs and publication conditions at the pinned workflow ref before
any dispatch. `mirror=false` alone is not a dry run. For the full graph use:

```bash
gh workflow run release.yml --repo domios-dev/domios --ref release/next \
  -f tag=vX.Y.Z -f dry_run=true -f mirror=false
```

A `release.yml` dispatch refuses unless `dry_run=true` and the ref is exactly release/next
branch; it always builds that branch head, whatever `tag` says, and can never publish.

The release branch push always packages with dry_run=true regardless of the publication switch.
The master merge push selects its retained green release push run; RELEASE_PUBLISH_ENABLED must be true for
publication, and the protected `release-publish` gate remains required.

Verify the remote ref resolves to the reviewed SHA before dispatch. Capture the returned/new run
ID and its workflow/source identity. Do not identify a run merely as the latest result in a list.
Dispatched dry runs require the exact-SHA qualification receipt. In the release push run,
packaging starts once the fast tier resolves the source SHA, even when a fast check failed, so one
push surfaces build and test failures together. Promotion still requires the whole push run green.
Dispatched dry runs create no drafts, uploads, tags or public releases. Release-push qualification
has one exception: it creates hidden drafts in the source and transition mirror repositories and
uploads each platform immediately after signing and local verification. It still creates no git
tag, public release, channel publication or issue closure. It proves draft writes, not public CDN behavior.

Each qualification run owns `qualification-vX.Y.Z-RUN_ID`, with its exact source SHA and run ID in
the draft body. Platform jobs clear only their own assets at startup; successful uploads are
API-digest checked against the signed-byte receipts and leave `qualification-PLATFORM.json`.
A failed run keeps its partial hidden drafts and completion receipts. Failed-job reruns reuse
the same run draft. A newer run starts its own draft; platform startup deletes older hidden
drafts of that version, never published releases. Uploads target the admitted numeric draft ID,
so a cancelled older job cannot upload into the replacement. Draft preparation refuses a version whose
`vX.Y.Z` release is already published: bump package.json before pushing release/next again, since
such a draft could never be promoted.

Dry-run platform jobs verify every payload signature against local bytes in `capture()` and upload
API-digest-verified assets plus `updater-*.json` fragments and `qualification-*.json` receipts to
the hidden qualification draft (only draftless manual `release.yml` dispatches retain bytes in the
private MinIO CI store under `<run-id>/release-dry-run/<platform>/`). There is no separate dry-run
manifest verification job on `release/next`. Instead, during `master` publication behind the single
`release-publish` gate, `release-manifest-validate.yml` runs `aggregate-draft`: it reads only the
tiny draft metadata assets (~16 KB) and GitHub server-computed SHA-256 API digests (zero MinIO
payload downloads), verifies all six platform receipts, headless manifests/checksums, mirror
digests, merged `domios-latest*.json` contracts, and minisign `version:` trusted-comment signatures,
then retargets and publishes the draft. No public release, tag, channel asset or issue-closure
boundary is created before owner approval.

Builds start after the frontend bundle, beside the Rust suites. There are no tier polling jobs.
The Linux full suite defaults to hosted `ubuntu-24.04`; `CI_LINUX_RUST_FULL_RUNNER=hosted`
explicitly selects it too. Native Windows, macOS and embeddings have hosted defaults.
Embeddings start independently of the platform matrix because they consume no platform artifacts.
Targets remain per workspace.

The only application publication path is the admin merge of the release PR; behind the single
`release-publish` gate, `release-manifest-validate.yml` assembles `domios-latest*.json` directly
from the admitted run's hidden draft metadata and API digests (`aggregate-draft`), retargets the
draft to `vX.Y.Z` (`retarget`), uploads manifests and `SHA256SUMS.txt`, and publishes it without
downloading or re-hashing payloads. A foreign or incomplete draft refuses publication. There is no dispatch fallback: a failed publication is
repaired by rerunning the failed jobs of that same master push run, and a further change takes a new
version. `release-publish.yml` remains as a rehearsal only and refuses `rehearsal=false`:

```bash
gh workflow run release-publish.yml --repo domios-dev/domios --ref release/next \
  -f run_id=<dry-run run id> -f tag=vX.Y.Z -f rehearsal=true
```

`scripts/release-publish.sh` refuses unless the run is a completed, successful tests.yml release push run
on `release/next` whose platform, test and manifest jobs all succeeded. The rehearsal checks both
tokens' write access, downloads and re-validates every retained byte and signature, and changes
nothing. The owner dispatches it (runs unattended in `release-build` because rehearsal mutates nothing public).

The store endpoint is defined once in `scripts/ci-store.sh`. When a CI job finds it unreachable,
`ci-artifact.sh put` spools the file with a warning and the job's `ci-artifact-spool` action uploads
it as a run artifact; `get`/`get-prefix` read `<run-id>/...` keys back from that run's artifacts.
`put` re-probes the store once before spooling. Once the store is back, reads return store and spooled
objects together; a key present in both takes the newest copy (store LastModified against artifact
`created_at`) and stops with `copy_order_ambiguous` when the two lie within the clock-skew bound.
`manifest-local-verification.json` records `retained_via` and a per-file `location`. Rust jobs then
compile with a job-local sccache that `build.sh cache-release` stops at job end. A reachable store
that refuses a request, and any digest or signature mismatch, still fail.

For one platform, direct-dispatch `release-linux.yml`, `release-windows.yml`, `release-windows-arm64.yml` or
`release-macos-build.yml` with explicit `source_ref`, tag, selected architecture, `dry_run=true`
and `mirror=false`, using that workflow's declared inputs. A `tests.yml` dispatch runs the fast tier only;
dispatch it from release/next with a full 40-hex `source_ref` already reachable from master, develop
or that release branch. Admission refuses anything else, so a contributor's PR head never reaches the farm.
Direct platform dispatch cannot mutate release assets. Its guard distinguishes the direct workflow
name from a manually dispatched release.yml caller: reusable workflows inherit the caller's event.
A dispatched release.yml caller is always a dry run; publication arrives only as the master push event.

`tests-fast.yml` resolves scope once and passes it to `tests-rust.yml`. Required Rust
receipts include one nonempty Linux full suite, macOS and Windows subsets, and embeddings.
Native subsets retain their own cfg-gated tests. Frontend production owns TypeScript;
Windows has a focused pnpm symlink/subst identity regression with a TS2451 negative control.
Signing, notarization, bundle smoke, updater signatures and served-byte checks remain release gates.

## One build, two distributions

Linux and Windows arm64 compile unsigned on hosted native runners, then transfer a
digest-pinned stage and bundles to private finalize jobs for signing, bundle smoke,
headless validation and the existing private/public receipts. Hosted jobs receive
the public client configuration and the cache store, never signing secrets.
See [hosted arm64 setup and measurement](../../../docs/release/hosted-arm64.md) before
the first run; the initial policy deliberately measures cold compilation without Tailnet.

A release run builds the platform-independent frontend once in its `frontend-dist` job; each
platform job fetches that archive, checks its SHA-256 and installs it as `dist` through
`CODETERM_FRONTEND_ARCHIVE`/`CODETERM_FRONTEND_SHA256` instead of building it. Direct platform
dispatches, without that digest, still build their own frontend.

Per target, build CLI and release server once, then native client once. Both distributions
consume the same final server/CLI/resources; packaging must not compile them again.

1. `release-inputs --for-bundle` builds inputs and stages the actual frontend at
   `target/domios-package/dist` before Tauri compilation. Compile-only resource stubs are marked;
   they never authorize packaging.
2. `tauri build --no-bundle` compiles the native client (`domios-app`, with .exe on Windows); the
   packaged CLI ships `domios` and `codeterm` from identical signed bytes. Linux's compile-only config empties resources/externalBin to
   avoid the raw server-file/resource-directory collision. Restore full platform maps for bundling.
   macOS also empties compile-only externalBin: tauri-build otherwise copies the sidecar stub
   over the already signed Cargo server when both share the target release directory.
3. `scripts/release-stage.mjs stage-full` replaces the compile stage with complete resources and
   manifests from final executable bytes. The stable Tauri source is `target/domios-package/`;
   the target receipt stage is `release-artifacts/common-stage/<rust-target>/`.
4. Use the pinned Tauri CLI from the frozen lockfile and `tauri bundle --no-binary-patching`.
   Earlier bundlers mutate the client after its manifest digest is frozen. Never repair a finished
   installer by replacing its embedded resource. Bundle-only must reuse the compiled client.
5. Finalize extracts the full package and compares manifest/server/CLI bytes to the stage, then
   produces the headless archive, checksum and metadata and independently reads them back.
   Missing resources, stubs, symlinks, path escapes, extras or changed bytes fail closed.
   On Windows use `build.ps1 release-finalize` so Cargo receipt paths remain accessible through
   the gateway's stable drive mapping; direct finalize after gateway exit loses that mapping.

The stage receipt schema1 inventories every regular payload file except itself as UTF-8-sorted,
unique `{path,sha256}` rows, with platform/target/tag/version/source_sha identity. Required payload:
server, CLI, frontend index/assets, skills, LICENSE/NOTICE and Windows target ConPTY pair.
Use the existing validators in `headless-release-package.mjs`; do not invent a parallel schema.

Component manifest schema2 uses exact final `server_sha256`, independent `server_build`, API and
bootstrap versions, plus platform-specific `client_identity`:

| Package | Client identity | Server path relative to manifest resource root |
|---|---|---|
| Windows/Linux full | `sha256` of final native client | `domios-server/domios-server[.exe]` |
| macOS full | `macos_designated_requirement` | exactly `../MacOS/domios-server` |
| Headless, every OS | `none` | `domios-server/domios-server[.exe]` |

Full and headless manifests differ; their server digest/build/protocol identity and payload bytes
must agree. Headless `none` never enrolls a native client. Windows/Linux resolve resources through
Tauri resource_dir, not hardcoded installation paths. Platform overlays provide one server location.

### macOS signing

Sign/freeze CLI and nested server first. Tauri's sidecar source needs a byte-identical
`domios-server-<rust-target>` alias; the installed server is `Contents/MacOS/domios-server`.
The manifest is sealed at `Contents/Resources/server-component.json`.
Its client identity contains team_id, identifier `com.domios.app`, and exactly:

```text
anchor apple generic and identifier "com.domios.app" and certificate leaf[subject.OU] = "<TEAMID>"
```

Derive TEAMID from the approved signing identity. Do not embed the final outer app cdhash inside
its own seal. Runtime verifies the authenticated process and containing app through Security.framework.
No ad-hoc signer, raw-SHA/debug exception or unsigned adjacent manifest is permitted.

`scripts/release-macos-bundle.mjs` assembles the app without re-signing frozen nested bytes,
signs only the outer app, verifies byte equality and strict signing, creates the standard app-only
DMG, mounts it read-only and verifies the payload. The existing notary helper submits/staples the
DMG; staple/assess the app before creating its updater archive. Unexpected helper executables or
Tauri re-signing fail loudly. Native execution must validate this path; injected fixtures are only
source-contract evidence. Standard DMG, .app.tar.gz updater and self-install remain the transports.

DMG creation flushes staged filesystem writes with `sync` and makes one `hdiutil create` attempt.
On failure, the job retains `macos-dmg-diagnostics-<arch>-<attempt>` with bounded create output,
image/disk inventory and source/output file holders. Diagnostic failures preserve the create error;
use those receipts to identify contention before proposing recovery. No timed retry or forced detach.

### Runtime and bundle proof

Release build jobs retain bundle contents, digest and signing checks.
Windows jobs discover installed Python through the job-local tool-path helper; the service
PATH may differ from an interactive shell. Do not change machine execution policy to install it.

Native-client attach, browser authentication and cold update/restore require their own
platform evidence. A CLI integration pass does not establish those surfaces.

Headless users launch from the extracted root with
`./domios-server/domios-server start --production --json` (Windows: the .exe equivalent).
The default resource root is executable parent-parent; `--resources` overrides it. Authenticate
through WebGate using protected local configuration. Never expose credentials in archive or output.

## Manual move from CodeTerm (1.15.2)

Publish [the exact owner install steps](../../../docs/release/1.15.2-manual-install.md)
in both release bodies; `sync-release-notes.mjs` appends them for v1.15.2.
Quit the old app and disable its autostart before installing Domios fresh:

- Windows: run the new setup into `%LOCALAPPDATA%\Domios`, then run the old
  uninstaller in `%LOCALAPPDATA%\CodeTerm` (normally `uninstall.exe`). Remove
  any remaining `CodeTerm-Autostart` task and old shortcuts/pins.
- macOS: install `/Applications/Domios.app` from its DMG, then delete
  `/Applications/CodeTerm.app`. Remove the old Login Item and unload/remove
  `~/Library/LaunchAgents/com.codeterm.app.plist` if present.
- Linux: install the Domios package, then remove `codeterm` with the same package
  manager (`sudo apt remove codeterm` or `sudo rpm -e codeterm`). Remove the old
  AppImage/desktop entry instead for an AppImage install. Disable/remove the old
  `codeterm.service` user unit. A package-file conflict requires removing the
  old package before retrying the new install; never force-overwrite it.

Launch Domios once to install/repair `~/.domios/bin/domios` and `codeterm`
(the same CLI, with `.exe` on Windows), then re-enable autostart if desired.
In a new terminal, `where.exe domios` / `where.exe codeterm` (Windows) or
`command -v domios` / `command -v codeterm` (Unix) must select those CLI entries
or their `~/.local/bin` links. Deb/RPM own `/usr/bin/domios` and `/usr/bin/codeterm`;
the GUI is `domios-app[.exe]`, so CLI PATH never chooses a GUI executable.
macOS and AppImage keep user CLI links; users control their shell PATH.
The app never edits shell dotfiles. Remove old PATH entries,
shortcuts, and URL/file handlers; verify `domios://` opens only Domios. Keep all
`~/.domios` data. No automatic data migration, install shim or copied OS grants.

macOS `com.domios.app` needs fresh TCC microphone/Accessibility grants; Keychain
items authorized to the old signed identity may prompt or require sign-in again.
Windows uses a new notification AUMID and preferences; allow Domios notifications.
Verify those prompts on owner installs; source/config checks are not permission proof.

The old 1.15.1 updater otherwise installs side by side on Windows, replaces the
bundle at its old path on macOS, and risks side-by-side/conflicting packages on
Linux (or an AppImage with the old filename). New clients exclusively use
`domios-latest*.json`. Application publication generates `latest*.json` refusals
for the old channels and Deb/RPM transports with manual notes and no platforms.
Old discovery reports incompatible with these notes; forced install fails before
artifact download or server shutdown. Metadata cannot add a custom old-binary dialog.
Verify the served legacy refusals as well as the new signed manifests before calling
publication complete. Never upload a Domios payload into a legacy manifest.

## Credentials, caches and runners

New CI values: each lives once, as a repository secret, set from the vault through stdin
(`gh secret set NAME --repo domios-dev/domios`). Signing credentials go in `release-build` and
publication credentials in `release-publish` (with no repository-level duplicates); no non-release job
declares either environment. A host or address is a secret,
never a tracked file; a job passes it beside the keys that use it.

Use protected environment secrets and `scripts/release-signing-material.py`. macOS jobs import the approved
certificate and pinned Apple intermediates into a unique RUNNER_TEMP keychain, validate team/identity
and notary credentials, and clean up only their own keychain/files in always(). No persistent login
keychain changes or copied private keys are a release prerequisite. Updater keys use temporary
restricted files; Tauri needs `TAURI_SIGNING_PRIVATE_KEY` pointing to the prepared key file.
Off-CI recovery copies live in Bitwarden, read with `domios mem secret get --name <slug>` and
never printed: `codeterm-tauri-minisign-private-key` (updater signing, empty password; its public
key is `tauri.conf.json` `plugins.updater.pubkey`) and `codeterm-apple-notary-env`. The Developer ID
certificate is provisioned as the `APPLE_CERTIFICATE`/`APPLE_CERTIFICATE_PASSWORD` `release-build` environment secrets.
Windows updater signatures are not Authenticode: no Authenticode signing is currently configured.

Windows installer hooks run in Windows PowerShell 5.1, not pwsh. Verify installer
preflight against an empty isolated install directory during native installer QA.

### Runner map

Release workflows verify the compiled server's production analytics fingerprint with
`scripts/check-release-analytics-key.mjs` before uploads. The analytics build script tracks both
key variables and emits non-secret hash cfgs so sccache cannot reuse a keyless build; never
replace the binary check with a secret-presence check or print the keys.

Privileged `runs-on` selectors use `fromJSON(variable || '<hosted image as JSON>')`, directly or
through a matrix value. Set each runner variable to a JSON string for a hosted image or a JSON
array for self-hosted labels. The complete array is selected; no workflow adds an outer
`self-hosted` constraint. Empty variables use hosted defaults. For example, the literal variable
value `"macos-15"` selects hosted ARM macOS, and `["self-hosted","macOS","host-air"]` selects
that authorized private host. The double quotes are part of the hosted variable value.

| Repository variable | Hosted value / default | Surface |
|---|---|---|
| `CI_LINUX_LIGHT_RUNNER` | `"ubuntu-24.04"` | Linux checks, utility and publication jobs |
| `CI_LINUX_ARM64_RUNNER` | `"ubuntu-24.04-arm"` | Native ARM Linux builds, precheck and image baking |
| `CI_WINDOWS_RUNNER` | `"windows-2025"` | Native Windows tests and qualification |
| `CI_WINDOWS_ARM64_RUNNER` | `"windows-11-arm"` | Native Windows ARM signing/smoke |
| `CI_MACOS_RUST_RUNNER` | `"macos-15"` | Native macOS tests and artifact smoke |
| `CI_MACOS_EMBEDDINGS_RUNNER` | `"macos-15"` | Embeddings |
| `CI_LINUX_RUST_FULL_RUNNER` | `"ubuntu-24.04"` (also accepts `hosted`) | Linux full Rust suite |
| `CI_RELEASE_EVIDENCE_RUNNER` | `"ubuntu-24.04"` | Promotion of retained release evidence |
| `RELEASE_MACOS_ARM64_RUNNER` | `"macos-15"` | ARM packaging, signing/cache probes and precheck |
| `RELEASE_MACOS_X64_RUNNER` | `"macos-15-intel"` | Intel packaging, signing/cache probes and precheck |
| `RELEASE_LINUX_X64_RUNNER` | `"ubuntu-24.04"` | Linux x64 packaging and credential/cache probes |
| `RELEASE_WINDOWS_X64_RUNNER` | `"windows-2025"` | Windows x64 packaging and credential/cache probes |
| `RELEASE_WINDOWS_ARM64_COMPILE_RUNNER` | `"windows-2025"` | Windows ARM cross-compilation and credential/cache probes |

`CI_STEP_RUNNERS` is a JSON object mapping the diagnostic choices `hosted-linux`,
`hosted-windows`, `hosted-macos` to image strings or label arrays. Its default is
`{"hosted-linux":"ubuntu-24.04","hosted-windows":"windows-2025","hosted-macos":"macos-15"}`.
These choice names identify the diagnostic platform; actual setup follows `runner.environment`.

Before integrating a routing change, have the Orchestrator set the values above (or clear them
to use defaults). Old plain image values must become JSON strings; `RELEASE_*_LABEL` variables
are unused. Never change repository variables as a Worker. Self-hosted examples are
`["self-hosted","Linux","linux-build","host-ubunta"]` for Linux,
`["self-hosted","Windows","windows-build","host-rog"]` for Windows, and
`["self-hosted","macOS","rust-shard","host-air"]` for macOS tests. Respect current exclusions.
Keep native ARM selectors on ARM machines; Windows ARM compile intentionally uses an x64 host.

Hosted compile jobs install pinned Rust/targets, Node/pnpm and sccache as needed. Cache setup
uses the existing public store route with repository credentials when reachable and the Actions
cache fallback otherwise. Private runners retain their installed toolchain/cache policy. Hosted
macOS imports `APPLE_*` secrets into the existing temporary keychain and cleans it in `always()`;
Windows retains the updater minisign key. The protected `release-build` environment remains required.

Precheck runs Linux ARM/x64 and macOS ARM/x64 in native matrix jobs; it needs no Docker on a Mac.
Image baking uses native Linux ARM/x64 jobs and verifies each resulting Docker image in that job.
Hosted image layers are ephemeral; precheck does not depend on a previous baking run.

After real-merging the reviewed commit, dispatch `release-credentials.yml` from that exact
release branch with `notary_probe=true` and empty `macos_label`. Verify all configured Mac,
Windows, Linux and shared-cache matrix jobs finish on the intended runners, including the Intel
Mac notarization probe. For a single Mac diagnostic, `macos_label=macos-15` or
`macos_label=macos-15-intel` selects that hosted image; another label explicitly selects a
self-hosted Mac. A successful dispatch is not a probe pass: read the completed jobs and logs.
Then use the release push CI to prove hosted packaging, notarization, updater signatures
and retained artifact readback. Local lint cannot establish these platform results.

A persistent self-hosted runner accumulates job PATH entries in its `.path` file. On Windows an
oversized `.path` truncates PATH and Bash loses tools such as pnpm; keep it to the base toolchain
entries and restart the runner service after cleaning it.

Planned names follow `<machine>-<os>-<arch>[-role]`; renames re-register one machine at a time between
runs, passing the current labels plus `host-<machine>`. Before dispatching on a new or changed macOS
builder, run `gh workflow run release-credentials.yml -f macos_label=<label> -f notary_probe=true`:
it checks only that runner and notarizes a trivial app there in minutes.

Use the existing sccache policy and named cache-verify/cache-stats operations. Configured zero
counters do not prove a live cache or reuse. Container evidence comes from its own cache server,
not host statistics. Recovery/image baking follows the build-machine skill and assigned authority;
no automatic reboots, pruning, runner provisioning or global configuration changes.
Rust warning findings are advisory; cleanup follows the release on the owning platform.
Reports must remain complete: never inflate baselines or treat missing/cancelled reports as clean. Retrieve CI report evidence
through the existing ci-artifact tooling rather than assuming GitHub artifact storage.

## Monitoring and failure recovery

CI normally finishes independent test jobs after failure, and release packaging runs beside them, so wait for the whole run and fix every failure in one batch. The aggregate reports named failures and timeouts. Activation and verification: [CI failure notifications](ci-failure-notifications.md). Runner loss and job timeout still need an external failure observer; an in-run hook cannot execute on a dead runner.

Read `domios docs BLUEPRINTS`. Scope monitors to the candidate commit and its CI result, then bind any run detail to that SHA; validate the probe once
and verify blueprint show names that run's real bucket. Handle success, failure, cancellation,
probe error and queued-too-long explicitly. Stop at terminal; never leave repeated failing probes,
sleep/poll loops or duplicate watchers. A launch acknowledgement is not a completed build receipt.

Fetch completed job logs while siblings run:

```bash
gh api repos/domios-dev/domios/actions/runs/<run-id>/jobs --paginate
gh api repos/domios-dev/domios/actions/jobs/<job-id>/logs
```

Classify the first error as pipeline, product or machine failure. Fix owned pipeline defects with
focused checks; route product defects with exact SHA/job/step/log. Collect remaining platform evidence
without blind reruns. A source fix needs a new SHA/run; do not combine artifacts across candidates.
For a proven environmental failure on unchanged source, rerun only the failed job after recovery.
After publication starts, recover the original manifest/promote job rather than rebuilding that version.

Manual fallback uses the same committed build/stage/readback helpers on an authorized peer through
the build gateway, isolated checkout and output directory. Inspect helpers before invoking: some
legacy wrappers upload or install. Missing signing/notary inputs remain an explicit verification gap;
unsigned diagnostics cannot be called signed releases. No file swaps or process-kill workaround.

### Before pushing a fix to a release branch

Every release-branch push restarts the full graph, so a fix must not introduce the next failure:

- Collect every failed job of the run first and fix them as one batch.
- For changes to build tooling, run the affected product entrypoint and its source guards.
- A behaviour change updates the tests that encode the old behaviour in the same commit.
- An environmental failure on unchanged source reruns only the failed jobs (`gh run rerun <id> --failed`).
  A rerun raises the run attempt, and publication refuses a qualification receipt from an older
  attempt: after it goes green, rerun the `qualification receipt` job alone (`gh run rerun --job <id>`).

### Known traps

- Include the admitted `tag_name` when PATCHing a qualification draft's body, then read back
  its identity. A body-only update can replace an unpublished tag with an `untagged-*` placeholder.
- Draft helpers must depend only on pure asset checks, outside the promotion/qualification graph.
  Capture imports them during top-level await; indirect imports back to its manifest also deadlock.
- rustc hides link.exe progress output (`Creating library ...`) only when the linker is the bare
  name `link.exe`; an absolute linker path produces advisory `linker_messages` warnings.
  Put the native MSVC tool directory first on PATH during warning cleanup.
- Windows `tar.exe` fails with `GetVolumePathName failed: 123` on the gateway's subst drive; run it
  from the real path (`realpathSync.native`).
- Tauri leaves its AppImage `*.AppDir` staging tree, which contains links, under the bundle
  directory; handoffs carry only finished `.deb`, `.AppImage` and `-setup.exe` packages.

## Publication, notes and issue closure

Public source, desktop downloads, updater manifests, frontend releases and the core plugin channel:
`domios-dev/domios`, written with the workflow `GITHUB_TOKEN`; no release job needs a personal token.
1.19 alone also writes `rollacode/codeterm-releases` through `PACKAGE_REPOS_TOKEN` so 1.18.x
fallback clients reach it; `git grep -n "1.19 transition mirror"` lists every such site to delete
once 1.19 ships. Public issues stay there, so automatic closure also uses `PACKAGE_REPOS_TOKEN`
and needs its Issues write.
`frontend-latest` and `codeterm-core-latest` stay `latest=false` so `releases/latest` is the app.
Events created by `GITHUB_TOKEN` start no workflow: the stamped tag and the published release
trigger nothing; every downstream job is a `workflow_call` of the same run.
Manifest URLs must be anonymously reachable public assets. macOS updater uses arch-specific
.app.tar.gz, Linux AppImage, Windows NSIS .exe; a DMG is not a macOS updater archive.
Keep signatures/fragments paired to the exact bytes from their producing run.

Each platform job cryptographically verifies its updater payload signatures against local bytes in
`capture()` and uploads API-digest-checked assets, `updater-*.json` fragments, and
`qualification-*.json` receipts to the hidden draft. Publication runs `aggregate-draft` directly
on those tiny draft metadata assets and GitHub API digests to assemble `domios-latest*.json` and
`manifest-local-verification.json`, retargets and publishes the draft, and `scripts/release-served-metadata.mjs` then
compares cache-busted public manifests (source, Debian and mirror) to that record, authenticates
the signatures' trusted version comments, and checks every signed asset with HEAD: HTTP 200 and
the qualified size are required. It downloads no payloads and does not re-hash them. Payload
signature validation belongs to qualification; publication checks signature, URL and sha256
metadata equality plus public availability. HEAD and size alone do not establish byte equality.
A partial recovery cannot mint complete release evidence. Manual mirror repair needs owner GO and
must reuse original verified artifacts/fragments, not handwrite a reduced domios-latest.json.

Served bytes are not the whole proof: on a host still running the previous version,
`domios update install --auto` must install this release and come back on the new pair with
sessions restored. A published defect ships as the next patch version through this same train;
never move a tag or re-upload changed bytes under a published version.

Sign macOS updater archives with `tauri signer sign --app-version "$VER"`, like Linux and Windows.
Manifest verification authenticates every trusted comment and requires exactly one matching `version:`
binding, including entries outside a selected artifact check; an unsigned or stale comment refuses release.

### Public release shape

Every published application version is exactly one public release: tag `vX.Y.Z`, title
`Domios X.Y.Z` (no `v`), human release notes, the platform payloads with their signature assets,
qualified manifests and `SHA256SUMS.txt`, not a prerelease, and explicitly marked Latest.
`release-promote.mjs checksums` writes `SHA256SUMS.txt` before un-drafting from the draft assets'
API digests, which upload already checked against the signed-byte receipts; it downloads no payload
and refuses a payload without an uploaded sha256 digest. The publish step sets
`--draft=false --prerelease=false --title "Domios X.Y.Z" --latest` and reads back `releases/latest`.
`frontend-latest`, `codeterm-core-latest` and `plugin-*` releases stay `latest=false`.

`sync-release-notes.mjs` maintains one substantive notes body on the source release, and on the
mirror when `--mirror-repo` is given (with `MIRROR_TOKEN`). For a placeholder (draft-only) body it
takes, in order: the `## [X.Y.Z]` section of `CHANGELOG.md` at the tag; the release PR body with
operator sections removed (`## Verification`, evidence, qualification, owner publication approval,
candidate/lanes, test plan, deferred/investigated, handoff), issue/waiver metadata lines and the
`This release uses commit` line; then GitHub generated notes. With version-bump GO, add the
`## [X.Y.Z]` CHANGELOG section on the release line with `### Highlights`, `### Fixed` and
`### Known issues` written for users; evidence belongs in the PR body, never in that section.
An owner test waiver still appends its visible section. Hidden qualification markers remain as
HTML comments for publication retries. Historical backfill mutates published notes and needs
explicit authorization.

### Qualification draft hygiene

Qualification drafts (`qualification-vX.Y.Z-RUN`, or an `untagged-*` placeholder carrying a
`<!-- qualification:` marker) are hidden drafts, never public; only repository writers see them in
the Releases list. After the source and mirror releases verify, `release-promote.mjs prune vX.Y.Z`
deletes every such draft of this or an older version in both repositories (numeric version order),
including drafts of runs that were never promoted. It refuses unless `vX.Y.Z` is published, never
touches a published release or a draft without the marker, and keeps drafts of newer versions that
may still be qualifying. A pre-existing orphan is removed by the next stable publication; removing
one sooner is a live mutation that needs owner GO.

Declare fixed issues as exact metadata, one per line:

```text
Repository-Issue: domios-dev/domios#<number>
Public-Issue: rollacode/codeterm-releases#<number>
```

Integration PRs use metadata; the final master PR gets generated closing keywords through
`release_issue_contract.py repository-closes`, `reconcile` and `audit-commits`. A generated
`Closes #N` beside the same declared `Repository-Issue` is one reference; the same form twice fails. Record investigated
and deferred issues with reasons; do not invent fixes or handwrite a second closing set.
Public issues close only after qualification plus this version's served metadata/status/size verification passes
`check-release-closure.mjs`. The closure boundary records validator run ID/repository/URL and source
SHA; readers confirm that run through Actions. A failed/cancelled run qualifies only when its
exact-attempt jobs prove published-source verification, Debian verification and boundary minting
succeeded in one job before any failure/cancellation. Missing/unverifiable boundaries are refused,
never inferred from asset presence or release ownership.
Included-history admission requires a published source release and its source boundary asset.
The legacy mirror's publication and assets are diagnostic only; after the public-source move,
the source repository also serves the verified public manifests. Actions evidence is still read
from the authoritative source repository; a boundary cannot redirect verification to a foreign repository.
Missing source assets, absent legacy mirror releases/assets and unreadable validator runs are
reported separately. The source-SHA, workflow, run/attempt and served metadata checks remain required.
Set repository variable `RELEASE_CLOSE_PUBLIC_ISSUES=false` when the owner closes public issues
manually; this skips only automatic closure, preserving publication verification and boundary evidence.
Included-history resolution first atomically fetches the exact source history and remote product tags without force. Fetch failures, conflicting tags and absence of a verified published boundary refuse resolution. It retains the fully qualified tag ref in evidence and prefers a reachable `vX.Y.Z` tag over a historical `release-X.Y.Z`
alias of the same version, resolves fully qualified tag refs, and still requires verified publication boundaries.
Associated PRs come from closed PRs sorted by update time, filtered by included merge SHA.
The scan ends at history exhaustion or two days before the boundary commit date; hitting its page bound first refuses.

## Cloud machine image

Every cloud machine image used by QA or production is built by CI from an exact commit SHA, pushed
to `ghcr.io/domios-dev/domios-cloud` with the workflow `GITHUB_TOKEN` (`packages: write`; no personal
tokens), verified anonymously pullable by digest and within its compressed size budget, and pinned by
`ghcr.io/domios-dev/domios-cloud@sha256:<64-hex>` (never by a floating tag).

### Candidate image (QA / pre-release)

`.github/workflows/cloud-image.yml` builds `docker/cloud.Dockerfile` with `ARCHIVE_SOURCE=ci-smoke`
and `ALLOW_CI_SMOKE=1` (writing `qa` into `/etc/domios-cloud-profile`, using the QA debug archive from
`scripts/docker/build-cloud-candidate-inputs.sh` with repo secrets `DOMIOS_QA_PROJECT_ID`,
`DOMIOS_QA_FIREBASE_API_KEY` and `DOMIOS_QA_FIREBASE_APP_ID`). It pushes to
`ghcr.io/domios-dev/domios-cloud:candidate-<sha12>`, checks anonymous GHCR manifest pullability,
`org.opencontainers.image.revision`/`org.domios.environment=qa` annotations, tag digest equality and
the 2048 MiB compressed size budget through `scripts/docker/verify-cloud-image.mjs`, and prints the
pinned digest ref in `$GITHUB_STEP_SUMMARY`.

Trigger paths (all owner-actor `rollacode` only):

- **Immutable candidate tag (works on integration branches before `master` has the workflow):**
  push a unique tag named exactly `cloud-candidate-<sha12>` pointing at the reviewed commit; never
  move or reuse a candidate tag. Candidate tags run on hosted `ubuntu-24.04` because `domios-trusted`
  permits self-hosted runners only on `release/next`.

  ```bash
  sha=$(git rev-parse <reviewed-commit>)
  git tag "cloud-candidate-${sha:0:12}" "$sha"
  git push origin "refs/tags/cloud-candidate-${sha:0:12}"
  ```

- **Release candidate branch:** pushes to `release/next` build automatically using
  `vars.RELEASE_LINUX_X64_RUNNER` (falling back to `"ubuntu-24.04"`).
- **Manual dispatch (once `cloud-image.yml` is on `master`):**
  `gh workflow run cloud-image.yml --repo domios-dev/domios --ref release/next -f source_sha=<40-hex-sha>`.

Hand the job summary's pinned `ghcr.io/domios-dev/domios-cloud@sha256:...` digest to live QA (Quill)
for the QA backend (`domios-signin-qa`).

### Signed release image (app publication)

After `release-manifest` publishes `vX.Y.Z` on `master`, `release.yml` calls
`.github/workflows/release-cloud-image.yml` in `release-build` (gated by `needs: release-manifest`
so no second owner approval is needed, while keeping `TAURI_SIGNING_PRIVATE_KEY` in `release-build`):

1. Downloads `domios-headless-vX.Y.Z-linux-x86_64.tar.gz`, `.sha256` and `.manifest.json` from the
   published release and verifies checksum, version and exact `source_sha`.
2. Runs `scripts/docker/sign-headless-feed.mjs` with `TAURI_SIGNING_PRIVATE_KEY` to produce and verify
   `domios-headless-linux-x86_64.json` against `packaging/docker/release.pub` (matching
   `src-tauri/tauri.conf.json`), then uploads that signed feed to the release.
3. Builds `docker/cloud.Dockerfile` with `ARCHIVE_SOURCE=signed-release` and `ALLOW_CI_SMOKE=0` so
   `packaging/docker/verify.py` verifies the minisign signature inside the build stage, pushes tagged
   `<version>` and `latest`, verifies anonymous pullability, `org.domios.environment=release`, tag
   digests and the 1536 MiB compressed size budget, and uploads plus anonymously reads back
   `domios-cloud-image.txt` (`ghcr.io/domios-dev/domios-cloud@sha256:...`) on the `vX.Y.Z` release.

Docker Buildx cache placement (`buildcache-amd64` and self-hosted `/tmp/domios-ci/buildx-cache/domios-cloud`)
lives in [the build skill](../build/SKILL.md#docker-smoke-inputs). Keep `cloud-image.yml` and
`release-cloud-image.yml` in `.github/admin/runner-group-policy.json` for `release/next`.

### Production pointer update (owner GO required)

Publishing a release never mutates the production Firebase backend automatically. After an
owner-approved app release publishes `domios-cloud-image.txt`:

1. Read the release asset and confirm its digest matches the released `source_sha` and passes
   anonymous GHCR pull:

   ```bash
   img=$(curl -fsSL "https://github.com/domios-dev/domios/releases/download/vX.Y.Z/domios-cloud-image.txt")
   node scripts/docker/verify-cloud-image.mjs \
     --repo ghcr.io/domios-dev/domios-cloud \
     --digest "${img#*@}" \
     --expected-sha <released-40-hex-sha> \
     --expected-env release \
     --tag X.Y.Z --tag latest \
     --max-compressed-mib 1536
   ```

2. Obtain explicit **owner GO** (the same approval gate as a production Firebase deploy on
   `domios-d9357`).
3. Update `cloudProvisioning/config.ociImage` on `domios-d9357` to the exact pinned
   `ghcr.io/domios-dev/domios-cloud@sha256:<64-hex>` value through the audited admin path in
   `codeterm-firebase` (clearing any stale `flyOciImage` override so `ociImage` is authoritative),
   recording the release version, digest, and audit entry. Never point production at a floating tag
   (`latest` or `<version>`) or at a `candidate-*` (`qa` profile) digest.

## Handoff and closeout

For release pipeline edits, run `node scripts/test-catalogue.mjs run --entry release-promotion`,
`node --test scripts/docker/cloud-image.test.mjs`, and `actionlint .github/workflows/*.yml`, and
inspect changed workflow YAML and runner-group coverage. These lightweight checks run in PR
CI; live qualification and publication prove GitHub behavior and elapsed time.

Keep a handoff file current with candidate and workflow SHAs, run URL/ID, inputs, actual per-job
runner names, first failures and owners, build counts per target, artifact names/sizes/SHA256,
full/headless server/CLI equality, extraction/checksum readback, smoke receipts and every unrun or
UNVERIFIED platform. Record signing/notarization/update gaps and any routing/config changes explicitly.
Deliver results once through `domios agent report`; milestones and blockers may be short updates.

After publication, verify the updater/install/restore surfaces authorized by the owner. Cleanup
follows the lane-cleanup and build skills, with ancestry checks and preserved unmerged work;
never sweep caches or delete worktrees merely because the release ended.

Implementation entry points: [release stage](../../../scripts/release-stage.mjs),
[macOS x64 helper](../../../scripts/release-macos-x86_64.sh).

<!-- revision: 48 -->
