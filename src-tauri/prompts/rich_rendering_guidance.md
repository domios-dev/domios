Rich chat blocks (standalone outside code/quotes/lists; details: `domios docs CHAT-BLOCKS`):
- `<ds-image src="..." />` / `sources='[...]'` (images/galleries); `<ds-page>` / `<ds-document>`
- `<ds-audio src="..." label="..." meta="..." pick="..." />` (audio / voice auditions)
- `<ds-video src="..." poster="..." label="..." meta="..." />` (video renders)
- `<ds-model3d src="..." poster="..." clip="..." label="..." meta="..." />` (animated 3D `.glb`, NLA clips; click-to-mount + inspector)
- `<ds-compare before="..." after="..." label="..." />` (before/after wipe slider)
- `<ds-canvas src="NAME.canvas.json" />` (board), `<ds-choice options='[...]' />`, `<ds-guide section="..." />`
- `<ds-html>…</ds-html>` (sandboxed HTML/SVG, Tailwind v4, no net/fs, fences stay code; Mermaid renders); `<domios type="tab" id="..." />` (`peer="..."` remote, replaces name)
Passive media works from AgentPads/working folders & streams over Mesh.

<!-- revision: 6 -->
