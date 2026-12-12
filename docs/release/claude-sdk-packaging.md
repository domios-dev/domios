# Claude SDK Runtime Packaging & Verification (P1–P2)

This document records the packaging architecture, T3 exclusion comparison across Domios Tauri configurations and release scripts, canonical generation commands, and integrated acceptance checks for the `claude` system plugin (`@anthropic-ai/claude-agent-sdk@0.3.321`).

## Architecture Overview

Domios ships the Claude SDK host (`plugins/provider-claude/sdk-host/`) and a self-contained pure-JS ESM vendor bundle (`plugins/provider-claude/sdk-host/vendor/claude-agent-sdk.mjs` + `claude-agent-sdk.manifest.json`) inside the `claude` system plugin.

Because `src-tauri/build/plugin_bundles.rs` copies every `runtime-files.txt`-allowed file under `plugins/provider-claude/` into `$OUT_DIR/bundled_plugins/claude/` and embeds it via `include_dir!` with compile-time `SYSTEM_PLUGIN_HASHES` inside `domios-server`:

1. **Every shipped target carries the verified SDK runtime automatically**:
   - Windows x64 / arm64 NSIS installers
   - macOS arm64 / x64 notarized `.dmg` and updater `.app.tar.gz`
   - Linux x64 / arm64 `.deb` and `.AppImage`
   - Standalone headless server `.tar.gz` archives across all 6 OS/arch targets (`darwin-{aarch64,x86_64}`, `linux-{aarch64,x86_64}`, `windows-{aarch64,x86_64}`)
   - Docker cloud image (`docker/cloud.Dockerfile` — `node:22-trixie-slim` + `@anthropic-ai/claude-code` + headless `domios-server`)
   - System plugin channel (`plugins/channel.json` + `scripts/publish-core-channel.mjs` `git archive`)
2. **Zero implicit developer dependencies**: Installed targets resolve only `<plugin_bundle>/sdk-host/vendor/claude-agent-sdk.mjs` verified against `claude-agent-sdk.manifest.json` (LF-normalized SHA-256 + pinned package/version + `minHostRuntimeVersion`) and `ProviderTrust`. Ambient `node_modules`, runtime downloads, and raw CLI/PTY console fallbacks are forbidden.
3. **Interactive & isolated rerank parity**: Both `codeterm-service-core::service::agent_runtime::launch_profile` (interactive sessions) and `codeterm-service-core::mem_host::sdk_rerank` (isolated memory rerank) run the shared `sdk_runtime_preflight` checks (plugin trust, non-symlink vendor manifest/SHA-256, forbidden platform package rejection, `node >= 18.14.0` version probe via `no_window_std`, PE/ELF/Mach-O architecture & execute-bit checks on `node` and `claude`, shell wrapper rejection).

## Comparison: T3 Exclusions vs. Domios Tauri Configs & Scripts

T3 (`references/t3code-current/scripts/build-desktop-artifact.ts:993,1046-1047`, `pnpm-lock.yaml:306-313`, `scripts/lib/cli-external-packages.ts`) bundles `@anthropic-ai/claude-agent-sdk` and pure-JS peers (`@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod`) into ESM and excludes the 8 optional `@anthropic-ai/claude-agent-sdk-{darwin,linux,win32}-*` platform native binary packages (so the desktop bundle stays clean, notarizable, and uses an explicit `claude` executable rather than unsigned nested platform binaries).

| Packaging surface | Role in Domios | T3 exclusion / SDK runtime disposition |
|---|---|---|
| `pnpm-workspace.yaml` | Workspace dependency resolution | Excludes all 8 `@anthropic-ai/claude-agent-sdk>@anthropic-ai/claude-agent-sdk-{darwin,linux,win32}-*` optional packages via pnpm `overrides: "-"`. |
| `plugins/provider-claude/package.json` | Plugin build-time dependencies | Exact-pins `@anthropic-ai/claude-agent-sdk@0.3.321`, `@anthropic-ai/sdk@0.93.0`, `@modelcontextprotocol/sdk@1.32.2`, `zod@4.6.7`. |
| `scripts/build-plugin.mjs` | Plugin bundler (`pnpm build:plugin claude`) | Capability-driven `buildSdkRuntime()` verifies exact pins, blocks any resolved/installed `@anthropic-ai/claude-agent-sdk-*` platform package, bundles pure-JS ESM into `sdk-host/vendor/claude-agent-sdk.mjs`, and writes `sdk-host/vendor/claude-agent-sdk.manifest.json` with LF-normalized SHA-256. |
| `src-tauri/tauri.conf.json` | Base Tauri desktop config | Declares `"resources": { "../dist": "dist", "../skills": "skills" }` (no `node_modules` resource tree). System plugins live inside `domios-server`. |
| `src-tauri/tauri.windows.conf.json` | Windows x64/arm64 NSIS config | Stages `../target/domios-package/cli`, `domios-server`, `server-component.json`, `conpty`. No `node_modules` or platform SDK binaries shipped; `domios-server.exe` embeds verified `claude` plugin + vendor bundle. Windows spawns use `process_util::no_window_std` (zero visible console). |
| `src-tauri/tauri.macos.conf.json` | macOS arm64/x64 DMG + `.app.tar.gz` config | Stages `../target/domios-package/cli`, `server-component.json`; `scripts/release-macos-bundle.mjs` places `domios-server` in `Contents/MacOS/` and signs/notarizes with hardened runtime. Excluding nested `@anthropic-ai/claude-agent-sdk-darwin-*` binaries prevents unsigned Mach-O failures under `codesign --verify --deep --strict` and notarization. |
| `src-tauri/tauri.linux.conf.json` | Linux x64/arm64 `.deb` + `.AppImage` config | Stages `../target/domios-package/cli`, `domios-server`, `server-component.json`; `scripts/release-linux-bundle.mjs` freezes the common stage into both `.deb` and `.AppImage`. Verified `claude` plugin + vendor bundle travel inside `domios-server`. |
| `src-tauri/tauri.dev.conf.json` | Local DEV bundle config | Overrides bundle targets/identifier for DEV; `scripts/dev-macos-bundle.mjs` and `scripts/dev-prep.mjs` reuse the same compiled `domios-server` with embedded `plugins/provider-claude/`. |
| `scripts/release-stage.mjs` & `scripts/headless-release-package.mjs` | Common stage & standalone headless server `.tar.gz` (6 targets) | Validates strict allowlist (`domios-server`, `cli`, `dist`, `skills`, `conpty`, `server-component.json`, `LICENSE`, `NOTICE`) with deterministic USTAR archives and SHA-256 readback. Verified SDK runtime travels embedded in `domios-server`. |
| `scripts/plugin-runtime-files.mjs` & `scripts/publish-core-channel.mjs` | System plugin runtime allowlist & `codeterm-core` channel publisher | `validateSdkRuntimeFiles()` and `archiveRuntimeFiles()` enforce inclusion of `sdk-host/index.mjs`, `sdk-host/rerank.mjs`, `sdk-host/vendor/claude-agent-sdk.{mjs,manifest.json}`, digest parity, and zero forbidden `claude-agent-sdk-*` entries. |
| `scripts/release-bundle-smoke.mjs` | CI artifact structural smoke (Windows, macOS, Linux) | `checkSdkRuntimePackaging()` verifies embedded `sdk-host/` + vendor bundle/manifest bytes inside extracted `domios-server` and fails if any `@anthropic-ai/claude-agent-sdk-*` platform package appears in extracted artifacts. |
| `docker/cloud.Dockerfile` & `packaging/docker/verify.py` | Cloud headless Docker image | Ships `node:22-trixie-slim`, `@anthropic-ai/claude-code`, and verified headless `domios-server` (no workspace `node_modules`). |

## Canonical Generation Commands (Required Before Building DEV / Releases)

Workers in isolated lanes never run `pnpm install`, `pnpm build:plugin`, or Cargo builds. After merging this lane in the canonical checkout, the canonical build owner must run:

```bash
pnpm install
pnpm build:plugin claude
```

This regenerates:
- `pnpm-lock.yaml` (resolving pinned `@anthropic-ai/claude-agent-sdk@0.3.321` + peers with all 8 optional platform binary packages excluded)
- `plugins/provider-claude/plugin.js`
- `plugins/provider-claude/sdk-host/vendor/claude-agent-sdk.mjs`
- `plugins/provider-claude/sdk-host/vendor/claude-agent-sdk.manifest.json`

Then commit the generated artifacts in canonical before building DEV, running verification gates, or packaging.

## Metadata, Upgrade & Integrity Contract (P2)

- **Metadata alignment**: `plugins/provider-claude/plugin.json`, `plugins/provider-claude/package.json`, and `plugins/channel.json` (`claude` entry) all declare `version: "1.15.0"` and `minCodeterm: "1.24.5"`.
- **No downgrade**: `codeterm-plugin::bundled::sync_to` upgrades older embedded bundles (`1.14.55 -> 1.15.0`) while preserving any already-installed newer channel version (`> 1.15.0`). `codeterm-plugins::compat::check` prevents hosts `< 1.24.5` from installing `1.15.0` from `codeterm-core`.
- **Tamper / mismatch refusal**: Modifying any file inside the installed system plugin triggers `ProviderTrust::Unverified` (via `bundle_hash`) and/or `verify_packaged_sdk_vendor` SHA-256 mismatch, blocking both interactive launch and isolated rerank with an actionable recovery hint (`domios plugin update-system claude` or reinstall).

## Integrated Qualification Checklist (Sol — P1 & P2)

1. **Clean install (no developer environment)**: Install built desktop / headless package into a path containing spaces with no source repo and no `node_modules` on `PATH`/`NODE_PATH`. Verify `domios-server` extracts `claude` (`1.15.0`) with matching SHA-256, zero visible Windows console windows, and starts a real target Haiku turn + isolated rerank.
2. **Prior-install upgrade**: Start from an isolated prior install (`<= 1.14.55` embedded `claude` with an existing Claude session/history), upgrade to `1.24.5`, verify plugin upgrades to `1.15.0` without downgrading a newer channel override, and resume the prior session cleanly.
3. **Failure & recovery exercises**:
   - Missing or `< 18.14.0` `node`: actionable Node.js diagnostic (no Claude CLI installer hint, no runtime download, no raw PTY fallback).
   - Missing or wrong-arch `claude` CLI / shell wrapper: explicit preflight refusal with `domios agent cli install claude`.
   - Tampered `sdk-host/vendor/claude-agent-sdk.mjs` or missing manifest: blocked with digest/integrity diagnostic; recovers cleanly after `domios plugin update-system claude` or reinstall.
4. **Owner browser handoff & remote target runtime**: Exercise sign-in / Haiku session against a remote Mesh peer or headless server target; confirm owner browser handoff completes sign-in while runtime discovery, vendor SHA-256 verification, and credential scope remain strictly on the remote target.
5. **Sanitized UI evidence**: Record target OS/arch, SHA, vendor SHA-256, console visibility, and sanitized owner UI screenshots per `sec_xue8pp`.
