---
name: first-party-apps
description: Develop, live-test, and prepare a release of a Domios first-party Workspace App.
---

# First-party Workspace Apps

Canvas lives in `apps/canvas/`. Audio Studio and Video Studio live in `apps-src/audio-studio/` and `apps-src/video-studio/`; `core-apps.json` names the embedded set. Browser is the native-surface plugin in `plugins/browser/`. Other official plugins live in the `domios-dev/domios-plugins` checkout; preserve each repository's ownership and release procedure.

Before creating another app, run `domios app search <words>` and inspect an existing match with `domios app docs <slug>`. For a directory-backed app, edit the owning checkout and build its payload using the app's own build instructions. For Canvas, keep `node scripts/build-core-apps.mjs --watch canvas` running in a development shell, then select `apps/canvas/dist` as the payload; Vite rebuilds on source edits and the app directory watcher reloads the result. On DEV, a local owner or General selects the payload, observes the running app reload, and switches back:

```bash
domios app source <slug> --dir <payload-dir>
domios app source <slug>
domios app source <slug> --released
```

A static edit reloads the frontend; `domios app reload <app-id>` restarts its backend. Keep project data in `DOMIOS_APP_DATA_DIR`, outside the payload. Browser is a native surface, so use its plugin workflow instead of the directory override. Verify the actual DEV result before handing off.

Core apps declare a semantic `version` in `domios-app.json`. For each distinct released payload, increase that version above every previously released core or channel copy of that slug; for studios, also update `package.json` to the same version. The host compares that one version across core and official channel copies; app revisions serve content refresh and do not determine source precedence. An unchanged payload keeps its version. Missing versions do not permit channel shadowing.

For the studios' independently updatable channel copies, the canonical build owner first produces their `core-dist` payloads. Stage the channel metadata and payloads into a new empty destination with `node scripts/stage-studio-channel.mjs <new-directory>`, then validate the staged channel with `node scripts/release-plugin.mjs --channel-root <new-directory> check`. Integrate the resulting plugin directories and metadata into the official `domios-plugins` checkout through its reviewed channel workflow. Staging and checking do not publish.

For core apps use the core build and release workflow in the `build` and `github-release` skills. Official capability plugins release independently through their channel: prepare matching manifest, package and channel versions using `scripts/release-plugin.mjs` with `--channel-root` for the external channel, then follow that channel's reviewed release procedure. Publication and tags need owner GO.

<!-- revision: 3 -->
