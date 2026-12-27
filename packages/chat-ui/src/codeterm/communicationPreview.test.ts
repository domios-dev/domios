import assert from "node:assert/strict";
import { communicationPreview } from "./communicationPreview";

assert.equal(communicationPreview("plan: pl_opaque\n## Changes\nbranch: lane/opaque\nsha: abcdef0123\n\n- **Delivered** [result](https://example.test)\nMore", "Message"), "Delivered result");
assert.equal(communicationPreview("## Changes\nplan: opaque\n", "Message"), "Message");
assert.equal(communicationPreview("First meaningful line\nSecond line", "Message"), "First meaningful line");
