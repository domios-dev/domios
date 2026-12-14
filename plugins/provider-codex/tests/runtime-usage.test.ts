import assert from "node:assert/strict";
import fs from "node:fs";
import {rateLimitEvents,sideLimitEvents} from "../src/runtimeUsage";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/runtime-rate-limits-credits.json",import.meta.url),"utf8"));
const balance = rateLimitEvents(fixture.balance.rateLimits);
const unlimited = rateLimitEvents(fixture.unlimited.rateLimits);
const noCredits = rateLimitEvents(fixture.noCredits.rateLimits);
const absent = rateLimitEvents(fixture.absent.rateLimits);

assert.deepEqual(balance[0],{
  kind:"rateLimits",
  rateLimits:[{window:"primary",usedPercent:25,resetsAt:1792472484000,windowMinutes:300}],
  accountCredits:{kind:"balance",balance:"123.4500"},
});
assert.deepEqual(unlimited[0],{
  kind:"rateLimits",
  rateLimits:[{window:"primary",usedPercent:25,resetsAt:1792472484000,windowMinutes:300}],
  accountCredits:{kind:"unlimited"},
});
assert.deepEqual(noCredits[0],{
  kind:"rateLimits",
  rateLimits:[{window:"primary",usedPercent:25,resetsAt:1792472484000,windowMinutes:300}],
  accountCredits:{kind:"balance",balance:"0"},
});
assert.deepEqual(absent[0],{kind:"rateLimits",rateLimits:noCredits[0].rateLimits});
assert.deepEqual(rateLimitEvents({limitId:"codex",credits:{hasCredits:true,unlimited:false,balance:"8.25"}})[0],{
  kind:"rateLimits",
  rateLimits:[],
  accountCredits:{kind:"balance",balance:"8.25"},
});
assert.deepEqual(rateLimitEvents({credits:{hasCredits:false,unlimited:false,balance:"0.0000"}}),[
  {kind:"rateLimits",rateLimits:[],accountCredits:{kind:"balance",balance:"0.0000"}},
]);
for (const balance of [null, "", "unknown", "-1", "NaN"]) {
  assert.deepEqual(rateLimitEvents({credits:{hasCredits:false,unlimited:false,balance}}),[]);
}
console.log("PASS Codex runtime account credits: balance, unlimited, unavailable and absent");

const side = {limitId:"codex_other",limitName:"GPT Spark",primary:{usedPercent:90,resetsAt:100,windowDurationMins:300},secondary:{usedPercent:40,resetsAt:200,windowDurationMins:10080}};
const sideWindows = [
  {window:"model:GPT Spark#primary",usedPercent:90,resetsAt:100000,windowMinutes:300},
  {window:"model:GPT Spark",usedPercent:40,resetsAt:200000,windowMinutes:10080},
];
const main = {limitId:"codex",primary:{usedPercent:10}};
assert.deepEqual(rateLimitEvents(main,undefined,{codex:main,codex_other:side}),[
  {kind:"rateLimits",rateLimits:[{window:"primary",usedPercent:10},...sideWindows]},
]);
assert.deepEqual(sideLimitEvents(side),[{kind:"rateLimits",rateLimits:sideWindows}]);
assert.deepEqual(sideLimitEvents({...side,limitName:null}),[]);
console.log("PASS Codex side limits keep their own names and windows");
