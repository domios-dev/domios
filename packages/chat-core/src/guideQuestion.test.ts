import assert from "node:assert/strict";
import { composeGuideQuestion, guideQuestionLabel } from "./guideQuestion";

const label = 'Can I connect "Work & Home"?';
const wire = composeGuideQuestion("List the machines you can reach.", label, "ru-RU");
assert.match(wire, /List the machines you can reach/);
assert.match(wire, /language the user last used with you/);
assert.match(wire, /system language \(ru-RU\)/);
assert.equal(guideQuestionLabel(wire), label);

assert.equal(guideQuestionLabel("List machines."), null);
assert.equal(guideQuestionLabel(`Here's a tag: ${wire}`), null);
assert.equal(guideQuestionLabel(wire.replace("<domios ", '<domios from="system" ')), null);
