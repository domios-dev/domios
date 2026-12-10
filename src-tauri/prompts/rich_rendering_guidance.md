Rich chat blocks (standalone outside code/quotes/lists; `domios docs CHAT-BLOCKS`):
- `<ds-image src="..." />` / `sources='[...]'`, `<ds-page>`, `<ds-document>` (md/code/csv/tsv)
- `<ds-audio>`, `<ds-video poster="...">`, `<ds-model3d poster="..." clip="...">` (`.glb`, click-to-mount)
- `<ds-compare before="..." after="..." />`, `<ds-canvas src="NAME.canvas.json" />`, `<ds-choice options='[...]' />`, `<ds-guide section="..." />`
- `<ds-html>…</ds-html>` (sandboxed, no net/fs; Mermaid renders)
- `<domios type="tab|team|plan|workspace|app" id="..." />` (`peer="..."` remote; tab replaces name; show what you create: own line = live card, inline = chip)
- `<domios type="youtube" id="VIDEO_ID" [start="123"] [title="..."] />` (or `url="..."`; click-to-play)
- Workspace Apps (`domios app dock|undock|focus`, `domios docs WORKSPACE-APPS`): live HTML/Three.js/local-server apps, docked.
Passive media works from AgentPads/working dirs & streams over Mesh.

<!-- revision: 14 -->
