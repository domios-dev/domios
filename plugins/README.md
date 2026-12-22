# Domios System Plugins

System plugins shipped with Domios live here (`codeterm-core` channel): agent providers (`provider-claude`, `provider-codex`, `provider-opencode`, `provider-cursor`, `provider-acp`, `provider-shared`), `browser`, `analytics`, and `telegram`. Other official capability plugins live in `domios-dev/domios-plugins`.

## Authoritative references

- Plugin host contract: [essences/core.md](../essences/core.md)
- TypeScript SDK and QuickJS `host.*` API: [packages/plugin-sdk/README.md](../packages/plugin-sdk/README.md)
- Agent provider `plugin.json` manifest, QuickJS `plugin.js` exports, and fixture capture: [.agents/skills/provider-authoring/SKILL.md](../.agents/skills/provider-authoring/SKILL.md) (§Manifest reference, §JS exports the bridge calls, §Fixture capture — the codex pattern)
- Integrations, bridges and graph nodes: [prod-docs/INTEGRATIONS.md](../prod-docs/INTEGRATIONS.md)

## Frontend `ProviderPlugin` contract

Each in-repo provider package can also expose a frontend module discovered by `src/lib/plugins/loader.ts` (`plugins/*/src/index.ts`) and typed by `src/lib/plugins/types.ts`. Plugins are stateless transforms plus a React component; the host owns the event list and current status so Vite HMR can swap module refs cleanly.

- `meta` — `{ id, displayName }`; `id` must match the backend provider id.
- `detect(sample)` — cheap structural fingerprint over `{ bytes, title? }` during tab warm-up; no I/O.
- `statusOf(event)` — maps one `ProviderEvent` to a coarse `TabStatus`, or `null` to keep the prior status.
- `Renderer(props)` — React component receiving `{ events, raw, send, status, tabId }`; mount `raw()` when no parsed events exist yet rather than rendering an empty box.
- `actions[]` — pure tab-chrome actions whose `run({ events })` returns text for the host to send, or `null` to cancel.
- Optional: `noisePatterns?: RegExp[]`, `titlePattern?: RegExp`, `imageSend?: { method: "clipboard-paste" | "path"; pasteKeystroke?: string }`.

## Running plugin tests

```bash
pnpm test:plugins        # all plugin suites + host registry
npx tsx plugins/provider-claude/tests/plugin.test.ts
```
