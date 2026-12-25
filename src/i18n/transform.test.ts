import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHECKED_ATTRIBUTE_COMPONENTS,
  I18N_VIRTUAL_SPECIFIER,
  analyzeSource,
  isTranslatableFile,
  transformSource,
} from "../../scripts/i18n/transform.mjs";
import { auditDisplayStrings } from "../../scripts/i18n/audit-display.mjs";

const REPO_ROOT = path.resolve(__dirname, "../..");

describe("build-time JSX i18n transform", () => {
  it("wraps standalone literal JSX text and decodes JSX HTML entities", () => {
    const input = `
      export function Card() {
        return (
          <section aria-label="Settings">
            <h2>General</h2>
            <p>Couldn&apos;t reach Domios.</p>
            <button title="Close settings">Save</button>
          </section>
        );
      }
    `;
    const result = transformSource(input, "src/components/Card.tsx");
    expect(result.changed).toBe(true);
    expect(result.code).toContain(`import { t as __t } from "${I18N_VIRTUAL_SPECIFIER}";`);
    expect(result.code).toContain(`aria-label={__t("Settings")}`);
    expect(result.code).toContain(`<h2>{__t("General")}</h2>`);
    expect(result.code).toContain(`<p>{__t("Couldn't reach Domios.")}</p>`);
    expect(result.code).toContain(`title={__t("Close settings")}`);
    expect(result.code).toContain(`>{__t("Save")}</button>`);
  });

  it("wraps standalone text beside a pure icon sibling", () => {
    const input = `
      export function Row() {
        return <li><Brain size={14} aria-hidden="true" />Helps memory find the best matches</li>;
      }
    `;
    const result = transformSource(input, "src/components/Row.tsx");
    expect(result.changed).toBe(true);
    expect(result.code).toContain(`{__t("Helps memory find the best matches")}`);
  });

  it("wraps literal title/placeholder/aria-label on host elements and only on checked allowlisted components", () => {
    const input = `
      export function Controls() {
        return (
          <div>
            <input placeholder="Search" aria-label="Filter items" value="Memory" />
            <Button title="Confirm" aria-label="Save changes">Save</Button>
            <LiquidFlip aria-label="Neighbors" checked={true} onCheckedChange={() => {}} />
            <DropdownSelect placeholder="Choose" aria-label="Theme" value="nord" options={[]} onChange={() => {}} />
            <AskButton label="Ask the General Agent: Help" title="Ask" question="Help me" />
            <CustomInput placeholder="Untrusted prop" aria-label="Untrusted label" title="Untrusted title" />
          </div>
        );
      }
    `;
    const result = transformSource(input, "src/components/Controls.tsx");
    // Host element attrs wrapped, value untouched
    expect(result.code).toContain(`placeholder={__t("Search")}`);
    expect(result.code).toContain(`aria-label={__t("Filter items")}`);
    expect(result.code).toContain(`value="Memory"`);
    // Checked allowlisted components wrapped
    expect(CHECKED_ATTRIBUTE_COMPONENTS.Button.has("title")).toBe(true);
    expect(result.code).toContain(`<Button title={__t("Confirm")} aria-label={__t("Save changes")}>{__t("Save")}</Button>`);
    expect(result.code).toContain(`<LiquidFlip aria-label={__t("Neighbors")}`);
    expect(result.code).toContain(`<DropdownSelect placeholder={__t("Choose")} aria-label={__t("Theme")}`);
    // Unchecked custom components NEVER wrapped (reported instead)
    expect(result.code).toContain(`<AskButton label="Ask the General Agent: Help" title="Ask" question="Help me" />`);
    expect(result.code).toContain(`<CustomInput placeholder="Untrusted prop" aria-label="Untrusted label" title="Untrusted title" />`);
    expect(result.uncheckedComponentAttrs.map((a) => `${a.tag}.${a.attr}`)).toEqual([
      "AskButton.label",
      "AskButton.title",
      "CustomInput.placeholder",
      "CustomInput.aria-label",
      "CustomInput.title",
    ]);
  });

  it("NEVER wraps JSX expressions, variables, ternaries, or template literals", () => {
    const input = `
      export function Dynamic({ workspace, cond, count }: { workspace: { name: string }; cond: boolean; count: number }) {
        return (
          <div title={workspace.name} aria-label={cond ? "Open" : "Close"}>
            <span>{workspace.name}</span>
            <span>{cond ? "Save" : "Cancel"}</span>
            <span>{\`Queued: \${count}\`}</span>
            <input placeholder={\`Search \${workspace.name}\`} />
          </div>
        );
      }
    `;
    const result = transformSource(input, "src/components/Dynamic.tsx");
    expect(result.changed).toBe(false);
    expect(result.wrapped).toHaveLength(0);
    expect(result.code).toBe(input);
  });

  it("NEVER wraps mixed JSX sentences (text + expression or inline phrasing elements)", () => {
    const input = `
      export function Mixed({ name, count }: { name: string; count: number }) {
        return (
          <div>
            <p>Open task {name}</p>
            <span>{count} messages queued</span>
            <p>Press <code>Esc</code> to exit</p>
            <p>Old folder kept at <code>{name}</code></p>
          </div>
        );
      }
    `;
    const result = transformSource(input, "src/components/Mixed.tsx");
    expect(result.changed).toBe(false);
    expect(result.wrapped).toHaveLength(0);
    expect(result.mixedSentences).toHaveLength(4);
    expect(result.code).toBe(input);
  });

  it("NEVER wraps sent payloads, callbacks, constants, code/pre/kbd/svg, or opt-out nodes", () => {
    const input = `
      const ASK_PROMPT = "Tell me about Domios.";
      export function Prompts({ send }: { send: (msg: string) => void }) {
        return (
          <div>
            <button onClick={() => send("Yes")} value="Yes">Approve</button>
            <button onClick={() => send(ASK_PROMPT)}>Ask</button>
            <code>Save</code>
            <pre>Open</pre>
            <kbd>Esc</kbd>
            <span data-i18n-ignore>Memory</span>
            <span translate="no">Workspace</span>
          </div>
        );
      }
    `;
    const result = transformSource(input, "src/components/Prompts.tsx");
    expect(result.changed).toBe(true);
    // Only display text of buttons is wrapped
    expect(result.code).toContain(`onClick={() => send("Yes")} value="Yes">{__t("Approve")}</button>`);
    expect(result.code).toContain(`onClick={() => send(ASK_PROMPT)}>{__t("Ask")}</button>`);
    expect(result.code).toContain(`const ASK_PROMPT = "Tell me about Domios.";`);
    expect(result.code).toContain(`<code>Save</code>`);
    expect(result.code).toContain(`<pre>Open</pre>`);
    expect(result.code).toContain(`<kbd>Esc</kbd>`);
    expect(result.code).toContain(`<span data-i18n-ignore>Memory</span>`);
    expect(result.code).toContain(`<span translate="no">Workspace</span>`);
  });

  it("excludes test files and src/i18n files from transformation", () => {
    expect(isTranslatableFile("src/components/Sidebar/Sidebar.tsx")).toBe(true);
    expect(isTranslatableFile("packages/chat-ui/src/blocks/ChoiceBlock.tsx")).toBe(true);
    expect(isTranslatableFile("src/components/Sidebar/Sidebar.test.tsx")).toBe(false);
    expect(isTranslatableFile("src/i18n/index.ts")).toBe(false);
    expect(isTranslatableFile("src/i18n/test.tsx")).toBe(false);
    expect(isTranslatableFile("src/lib/types.ts")).toBe(false);
  });

  it("leaves sent prompts and dynamic data untouched on real vertical-slice files", () => {
    const spinalPath = path.join(REPO_ROOT, "src/components/Sidebar/SpinalCord.tsx");
    const spinalCode = readFileSync(spinalPath, "utf8");
    const spinal = transformSource(spinalCode, spinalPath);
    expect(spinal.code).toContain(`const ASK_PROMPT = "Tell me about Domios's Spinal Cord`);
    expect(spinal.code).toContain(`ask(ASK_PROMPT, "Should I set up the Spinal Cord?")`);

    const choicePath = path.join(REPO_ROOT, "packages/chat-ui/src/blocks/ChoiceBlock.tsx");
    const choiceCode = readFileSync(choicePath, "utf8");
    const choice = analyzeSource(choiceCode, choicePath);
    // Agent-authored option `{label}` must never appear in wrapped literals
    expect(choice.wrapped.every((w) => w.key !== "label")).toBe(true);
  });
});

describe("display-string and msg() consumer audit", () => {
  it("flags untranslated display fields, view-model returns, and cross-file un-t()-ed msg() consumers", () => {
    const root = path.resolve(REPO_ROOT, "__virtual_audit__");
    const files = [
      {
        path: path.join(root, "src/model/menuModel.ts"),
        code: `
          import { msg } from "../i18n";
          export const SECTIONS = [{ id: "general", label: msg("General"), desc: msg("Theme and language") }];
          export function statusLabel(active: boolean) {
            return active ? "Running now" : "Stopped now";
          }
          export const RAW_CARD = {
            title: "Open workspace",
            description: \`Manage \${1} item\`,
          };
        `,
      },
      {
        path: path.join(root, "src/ui/Menu.tsx"),
        code: `
          import { SECTIONS } from "../model/menuModel";
          export function Menu() {
            return <div>{SECTIONS.map((s) => <span key={s.id}>{s.label} — {s.desc}</span>)}</div>;
          }
        `,
      },
    ];

    const res = auditDisplayStrings(files, root);
    expect(res.untranslatedDisplayFields.map((x) => x.field)).toEqual(["title", "description"]);
    expect(res.untranslatedViewModelReturns.map((x) => x.text)).toEqual(["Running now", "Stopped now"]);
    expect(res.untranslatedMsgUsages.map((x) => x.expr)).toEqual(["s.label", "s.desc"]);
    expect(res.reasonlessIgnores).toHaveLength(0);
  });

  it("accepts reasoned i18n-ignore comments and rejects reasonless ignores", () => {
    const root = path.resolve(REPO_ROOT, "__virtual_audit__");
    const files = [
      {
        path: path.join(root, "src/model/ignoredModel.ts"),
        code: `
          export const GOOD = {
            // i18n-ignore: prompt sent verbatim to agent
            message: "Explain this diff",
          };
          export const BAD = {
            // i18n-ignore
            label: "Missing reason",
          };
        `,
      },
    ];

    const res = auditDisplayStrings(files, root);
    expect(res.exceptions).toHaveLength(1);
    expect(res.exceptions[0].reason).toBe("prompt sent verbatim to agent");
    expect(res.reasonlessIgnores).toHaveLength(1);
    expect(res.untranslatedDisplayFields.map((x) => x.text)).toEqual(["Missing reason"]);
  });

  it("closes all 6 audit classes: template exprs, map/destructured/scalar msg, expanded fields/vars, default props, JSX child exprs, Descriptor/Outcome/AriaLabel", () => {
    const root = path.resolve(REPO_ROOT, "__virtual_audit_classes__");
    const files = [
      {
        path: path.join(root, "src/model/classesModel.ts"),
        code: `
          import { msg } from "../i18n";
          export const TITLE_MSG = msg("Stored title");
          export const STATUS_MAP: Record<string, { label: string }> = {
            ok: { label: msg("Connected") },
          };
          export function statusOutcome(ok: boolean): string {
            return ok ? "Ready now" : "Failed now";
          }
          export function itemDescriptor(flag: boolean) {
            const statusLabel = flag ? "Expired" : "Signed out";
            return {
              detailLine: [flag ? "This machine" : null].filter(Boolean).join(", "),
              heading: \`\${flag ? "Open item" : "Close item"}\`,
              statusLabel,
            };
          }
        `,
      },
      {
        path: path.join(root, "src/view/ClassesView.tsx"),
        code: `
          import { STATUS_MAP, TITLE_MSG } from "../model/classesModel";
          export function ClassesView({ label = "Thinking", openLabel, state }: { label?: string; openLabel?: string; state: string }) {
            const { label: mapped } = STATUS_MAP[state];
            return (
              <div aria-label={\`\${label} controls\`}>
                <span>{TITLE_MSG}</span>
                <span>{mapped}</span>
                <button>{openLabel ?? "Open"}</button>
                <style>{\`@keyframes spin { from { opacity: 0; } to { opacity: 1; } }\`}</style>
              </div>
            );
          }
        `,
      },
    ];

    const res = auditDisplayStrings(files, root);
    const fieldTexts = res.untranslatedDisplayFields.map((x) => `${x.field}:${x.text}`);
    expect(fieldTexts).toEqual(expect.arrayContaining([
      "var:statusLabel:Expired",
      "var:statusLabel:Signed out",
      "detailLine:This machine",
      "heading:Open item",
      "heading:Close item",
      "default:label:Thinking",
      "jsx:aria-label:{…} controls",
      "jsx:child:Open",
    ]));
    // <style> CSS child must NOT be flagged
    expect(fieldTexts.some((entry) => entry.includes("@keyframes"))).toBe(false);
    expect(res.untranslatedViewModelReturns.map((x) => x.text)).toEqual(["Ready now", "Failed now"]);
    expect(res.untranslatedMsgUsages.map((x) => x.expr)).toEqual(expect.arrayContaining(["TITLE_MSG", "mapped"]));
  });
});
