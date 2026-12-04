import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {validLimitMessage} from "./limitMessage";

const cases=JSON.parse(readFileSync(new URL("../../../src-tauri/crates/codeterm-plugin/src/js_runtime/parity_test/fixtures/limit-messages.json",import.meta.url),"utf8")) as {name:string;valid:boolean;contract:unknown}[];
test("limit message validation agrees with the manifest",()=>{
  for (const entry of cases) assert.equal(validLimitMessage(entry.contract),entry.valid,entry.name);
});
