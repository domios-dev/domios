// Run: npx tsx src/components/Sidebar/TeamUnit.status.test.ts

import assert from "node:assert/strict";
import { FIXTURE_PLAN, FIXTURE_TASK } from "../Canvas/cards/fixtures.testdata";
import { TaskStatus, type Plan } from "../Canvas/types";
import { deriveCardStatusCounts, deriveTeamTaskBuckets } from "./teamTaskStatus";

const plan: Plan = {
  ...FIXTURE_PLAN,
  tasks: [
    { ...FIXTURE_TASK, id: "pending", status: TaskStatus.Pending },
    { ...FIXTURE_TASK, id: "working", status: TaskStatus.InProgress },
    { ...FIXTURE_TASK, id: "paused", status: TaskStatus.Paused },
    { ...FIXTURE_TASK, id: "done", status: TaskStatus.Done },
  ],
};

const buckets = deriveTeamTaskBuckets(plan, {});

// Donut buckets stay a true partition of the plan's tasks: paused is never
// folded here, or the ring would double-count tasks across two arcs.
assert.equal(buckets.find((bucket) => bucket.key === "todo")?.count, 1);
assert.equal(buckets.find((bucket) => bucket.key === "in_progress")?.count, 1);
assert.deepEqual(buckets.map(bucket => bucket.key), ["todo", "in_progress", "blocked", "review", "paused", "done"]);
assert.equal(buckets.reduce((sum, bucket) => sum + bucket.count, 0), plan.tasks.length);
assert.equal(buckets.find((bucket) => bucket.key === "paused")?.count, 1);
assert.equal(buckets.find((bucket) => bucket.key === "done")?.count, 1);

const d12Plan: Plan = {
  ...FIXTURE_PLAN,
  tasks: [
    { ...FIXTURE_TASK, id: "pending-1", status: TaskStatus.Pending },
    { ...FIXTURE_TASK, id: "paused-1", status: TaskStatus.Paused },
    { ...FIXTURE_TASK, id: "paused-2", status: TaskStatus.Paused },
  ],
};
const d12Buckets = deriveTeamTaskBuckets(d12Plan, {});
const cardCounts = deriveCardStatusCounts(d12Buckets);
assert.equal(cardCounts.todo, 1, "paused tasks stay out of To do");
assert.equal(cardCounts.in_progress, 0);
assert.equal(cardCounts.paused, 2, "the detailed breakdown still reports paused=2 separately");

const projected=deriveTeamTaskBuckets({...FIXTURE_PLAN,tasks:[],task_counts:{total:1000,pending:600,in_progress:100,in_review:50,blocked:25,paused:25,done:200}},{});
assert.equal(projected.find((bucket)=>bucket.key==="todo")?.count,600,"pending counts do not include in-progress tasks");
assert.equal(projected.find((bucket)=>bucket.key==="in_progress")?.count,100,"summary counts do not depend on a truncated task window");
assert.equal(projected.find((bucket)=>bucket.key==="done")?.count,200);
assert.equal(projected.reduce((sum, bucket) => sum + bucket.count, 0), 1000);
assert.equal(deriveCardStatusCounts(projected).todo, 600, "To do contains pending tasks only");
assert.equal(deriveCardStatusCounts(projected).in_progress, 100);
console.log("TeamUnit status tests passed");
