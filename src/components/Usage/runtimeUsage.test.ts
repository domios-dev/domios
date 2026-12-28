import assert from "node:assert/strict";
import {accountUsageSnapshot,ownRuntimeUsage,latestUsageSnapshot,runtimeLimitsSnapshot,runtimeTokenBreakdown,runtimeAccountCreditsLabel,formatAccountCredits} from "./runtimeUsage";
import type {UsageSnapshot,RuntimeUsageProjection} from "../../types/usage";
const reading:RuntimeUsageProjection={tab_id:"own",thread_id:"thread",billing_mode:"subscription",token_usage:null,rate_limits:{captured_at:100,value:[{window:"primary",usedPercent:2,resetsAt:1000},{window:"secondary",usedPercent:0,resetsAt:2000}]}};
const snapshot={provider:"fixture",captured_at:100,runtime_usage:[reading]} as UsageSnapshot;
assert.equal(ownRuntimeUsage(snapshot,"foreign","thread"),null);
assert.equal(ownRuntimeUsage(snapshot,"own","old"),null);
assert.equal(ownRuntimeUsage(snapshot,"own","thread"),reading);
assert.equal(runtimeAccountCreditsLabel({kind:"balance",balance:"123.4500"}),"123.45");
assert.equal(runtimeAccountCreditsLabel({kind:"balance",balance:"0.00"}),null);
assert.equal(runtimeAccountCreditsLabel({kind:"unlimited"}),"Unlimited");
assert.equal(runtimeAccountCreditsLabel(undefined),null);
const resets={availableCount:3,nextExpiry:null,credits:null};
assert.deepEqual(runtimeLimitsSnapshot(snapshot,{...reading,resets}).resets,resets);
const limits=runtimeLimitsSnapshot(snapshot,reading);
assert.equal(runtimeLimitsSnapshot(snapshot,{...reading,account_id:"work"}).account_id,"work");
assert.equal(limits.session_pct,2);
assert.equal(limits.weekly_pct,0);
assert.equal(limits.session_resets_at,1000);
const weeklyOnly = runtimeLimitsSnapshot(snapshot, {...reading, rate_limits:{captured_at:100,value:[{window:"secondary",usedPercent:40,resetsAt:2000}]}});
assert.equal(weeklyOnly.session_pct,null);
assert.equal(weeklyOnly.session_resets_at,null);
assert.equal(weeklyOnly.weekly_pct,40);
assert.equal(weeklyOnly.weekly_resets_at,2000);
const modelOnly = runtimeLimitsSnapshot(snapshot, {...reading, rate_limits:{captured_at:100,value:[{window:"model:Large",usedPercent:90,resetsAt:2000}]}});
assert.equal(modelOnly.session_pct,null);
assert.equal(modelOnly.weekly_pct,null);
const api={...reading,billing_mode:"api" as const,token_usage:{captured_at:200,value:{input_tokens:100,output_tokens:20,cache_read_tokens:30}}};
assert.equal(runtimeLimitsSnapshot(limits,api).session_pct,null);
const latest = {...snapshot, parsed_ok:true, captured_at:200, weekly_pct:11};
assert.equal(latestUsageSnapshot({...latest,runtime_usage:[{...reading,account_id:"work"}]},"own","thread")?.weekly_pct,0);
assert.equal(latestUsageSnapshot(latest,"own","thread")?.weekly_pct,11);
assert.equal(latestUsageSnapshot({...latest,captured_at:50},"own","thread")?.weekly_pct,0);
assert.equal(latestUsageSnapshot({...latest,captured_at:50},"own","thread")?.captured_at,100);
assert.equal(latestUsageSnapshot({...latest,captured_at:100},"own","thread")?.weekly_pct,11);
assert.equal(latestUsageSnapshot({...latest,runtime_usage:[{...reading,rate_limits:null,token_usage:{captured_at:300,value:{input_tokens:1,output_tokens:2}}}]},"own","thread")?.weekly_pct,11);
assert.equal(latestUsageSnapshot({...latest,runtime_usage:[api]},"own","thread")?.session_pct,null);
assert.equal(latestUsageSnapshot(latest,"foreign","thread"),null);
assert.equal(latestUsageSnapshot({...latest,runtime_usage:undefined})?.weekly_pct,11);
assert.equal(runtimeTokenBreakdown(api),"Session input: 100; cached input: 30; cache write: 0; output: 20");
assert.equal(runtimeTokenBreakdown({...api, token_usage:null}), "Session tokens not reported");
console.log("PASS runtime usage: exact binding, windows, API tokens and optional cost");

assert.equal(formatAccountCredits("53200.2300300000"), "53,200.23");
assert.equal(formatAccountCredits("999.999"), "1,000");
assert.equal(formatAccountCredits("9007199254740993.125"), "9,007,199,254,740,993.13");
assert.equal(formatAccountCredits("0.0000000001"), "0");
assert.equal(formatAccountCredits("invalid"), "—");

const accountRow={provider:"fixture",captured_at:50,parsed_ok:true,session_pct:9,weekly_pct:4} as UsageSnapshot;
assert.equal(accountUsageSnapshot(accountRow),accountRow,"an account with no runtime readings shows its own row");
const older={...reading,tab_id:"older",rate_limits:{captured_at:90,value:[{window:"primary",usedPercent:1}]}};
const borrowed=accountUsageSnapshot({...accountRow,runtime_usage:[older,reading]});
assert.equal(borrowed?.session_pct,2,"the account shows the freshest subscription limits from its own tabs");
const apiOnly={...reading,billing_mode:"api" as const};
assert.equal(accountUsageSnapshot({...accountRow,runtime_usage:[apiOnly]})?.session_pct,9,"another tab's API-billed tokens never stand in for account limits");
assert.equal(accountUsageSnapshot({...accountRow,parsed_ok:false,runtime_usage:[apiOnly]}),null);

const primaryWeeklyOnly = runtimeLimitsSnapshot(snapshot, {...reading, rate_limits:{captured_at:100,value:[{window:"primary",usedPercent:10,resetsAt:3000,windowMinutes:10080}]}});
assert.equal(primaryWeeklyOnly.session_pct, null);
assert.equal(primaryWeeklyOnly.session_resets_at, null);
assert.equal(primaryWeeklyOnly.weekly_pct, 10);
assert.equal(primaryWeeklyOnly.weekly_resets_at, 3000);

const normalPair = runtimeLimitsSnapshot(snapshot, {...reading, rate_limits:{captured_at:100,value:[
  {window:"primary",usedPercent:18,resetsAt:1500,windowMinutes:300},
  {window:"secondary",usedPercent:42,resetsAt:3000,windowMinutes:10080},
]}});
assert.equal(normalPair.session_pct, 18);
assert.equal(normalPair.weekly_pct, 42);

const swappedPair = runtimeLimitsSnapshot(snapshot, {...reading, rate_limits:{captured_at:100,value:[
  {window:"primary",usedPercent:42,resetsAt:3000,windowMinutes:10080},
  {window:"secondary",usedPercent:18,resetsAt:1500,windowMinutes:300},
]}});
assert.equal(swappedPair.session_pct, 18);
assert.equal(swappedPair.session_resets_at, 1500);
assert.equal(swappedPair.weekly_pct, 42);
assert.equal(swappedPair.weekly_resets_at, 3000);

const acpUnnamed = runtimeLimitsSnapshot(snapshot, {...reading, rate_limits:{captured_at:100,value:[
  {window:"5h-quota",usedPercent:12,resetsAt:1100},
  {window:"7d-quota",usedPercent:34,resetsAt:2200},
]}});
assert.equal(acpUnnamed.session_pct, 12);
assert.equal(acpUnnamed.weekly_pct, 34);
