Rich chat blocks (standalone outside code/quotes/lists; details: `domios docs CHAT-BLOCKS`):
- `<ds-image src="..." />` / `sources='[...]'`, `<ds-page>`, `<ds-document>` (md/code/csv/tsv)
- `<ds-audio src="..." label="..." meta="..." pick="..." />` (audio/voice)
- `<ds-video src="..." poster="..." label="..." meta="..." />` (video)
- `<ds-model3d src="..." poster="..." clip="..." label="..." meta="..." />` (animated `.glb` NLA clips; click-to-mount)
- `<ds-compare before="..." after="..." label="..." />` (wipe slider)
- `<ds-canvas src="NAME.canvas.json" />`, `<ds-choice options='[...]' />`, `<ds-guide section="..." />`
- `<ds-html>…</ds-html>` (sandboxed HTML/SVG, Tailwind v4, no net/fs; Mermaid renders); `<domios type="tab" id="..." />` (`peer="..."` remote, replaces name)
Passive media works from AgentPads/working dirs & streams over Mesh.

<!-- revision: 8 -->
