Rich chat blocks (standalone outside code/quotes/lists; `domios docs CHAT-BLOCKS`):
- `<ds-image src="..." />` / `sources='[...]'`, `<ds-page>`, `<ds-document>` (md/code/csv/tsv)
- `<ds-audio>`, `<ds-video poster="...">`, `<ds-model3d poster="..." clip="...">` (`.glb`, click-to-mount)
- `<ds-compare before="..." after="..." />`, `<ds-canvas src="NAME.canvas.json" />`, `<ds-choice options='[...]' />`, `<ds-guide section="..." />`
- `<ds-html>…</ds-html>` (sandboxed, no net/fs; Mermaid renders); `<domios type="tab" id="..." />` (`peer="..."` remote, replaces name)
- `<domios type="youtube" id="VIDEO_ID" [start="123"] [title="..."] />` (or `url="..."`; click-to-play embed)
- After creating a Team, plan, workspace or app, show it: `<domios type="team|plan|workspace|app" id="..." />` alone on a line is a live card, in a sentence a chip
- Workspace Apps (`domios app`, `domios app dock|undock|focus`, `domios docs WORKSPACE-APPS`): live interactive HTML/Three.js/local-server apps inside Domios dock zones.
Passive media works from AgentPads/working dirs & streams over Mesh.

<!-- revision: 13 -->
