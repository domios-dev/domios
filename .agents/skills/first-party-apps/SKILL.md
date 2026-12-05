---
name: first-party-apps
description: Develop, live-test, and prepare a release of a Domios first-party Workspace App.
---

# First-party Workspace Apps

Canvas lives in `apps/canvas/`. Audio Studio and Video Studio live in `apps-src/audio-studio/` and `apps-src/video-studio/`; `core-apps.json` names the embedded set. Browser is the native-surface plugin in `plugins/browser/`. Other official plugins live in the `domios-dev/domios-plugins` checkout; preserve each repository's ownership and release procedure.

For a directory-backed app, edit the owning checkout and build its payload using the app's own build instructions. On DEV, a local owner or General selects the payload, observes the running app reload, and switches back:

```bash
domios app source <slug> --dir <payload-dir>
domios app source <slug>
domios app source <slug> --released
```

A static edit reloads the frontend; `domios app reload <app-id>` restarts its backend. Keep project data in `DOMIOS_APP_DATA_DIR`, outside the payload. Browser is a native surface, so use its plugin workflow instead of the directory override. Verify the actual DEV result before handing off.

For core apps use the core build and release workflow in the `build` and `github-release` skills. Official capability plugins release independently through their channel: prepare matching manifest, package and channel versions using `scripts/release-plugin.mjs` with `--channel-root` for the external channel, then follow that channel's reviewed release procedure. Publication and tags need owner GO.

<!-- revision: 1 -->
