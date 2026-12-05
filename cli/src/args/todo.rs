use clap::Subcommand;

#[derive(Subcommand)]
pub enum TodoAction {
    /// Read this agent tab's current bounded checklist.
    List,
    /// Share this tab's checklist with its parent; work may continue immediately.
    Submit,
    /// Mark a child's shared checklist reviewed.
    Approve {
        #[arg(long, value_name = "ID")]
        tab: String,
        #[arg(long, value_name = "PATH")]
        note_from_pad: Option<String>,
    },
    /// Review and amend a child's checklist; seeded criteria stay locked.
    /// Input: [{"id"?: string, "content"?: string, "status": "pending|in_progress|completed|blocked|skipped", "activeForm"?: string, "link"?: string, "reason"?: string}]. New items require content; activeForm defaults to content. Blocked/skipped require reason.
    Amend {
        #[arg(long, value_name = "ID")]
        tab: String,
        #[arg(long, value_name = "PATH")]
        from_pad: String,
        #[arg(long, value_name = "PATH")]
        note_from_pad: Option<String>,
    },
    /// Declare this tab's whole checklist: created on first write, then reconciled; locked items stay.
    #[command(after_help = r#"Write your plan as a JSON array in your pad, then run:
  domios todo write --from-pad todos.json

New steps (omit id; activeForm defaults to content):
  [{"content":"Inspect","status":"in_progress"},{"content":"Verify","status":"pending"}]

Update existing items using ids from domios todo list; content may be omitted:
  [{"id":"<inspect-id>","status":"completed"},{"id":"<verify-id>","status":"in_progress"}]
Replace the example ids with current ids and include every unlocked step you want to keep.
Statuses: pending | in_progress | completed | blocked | skipped.
Blocked/skipped require reason. At most one item in this tab's entire checklist may
be in_progress, including omitted locked entries. A refusal applies no changes.

Dispatch acceptance criteria and QA checks are locked: omission preserves them,
including status; write cannot retitle them. Update their status by id when needed.
Your own plan steps are unlocked: new content adds a step; omission removes it.
Keep an existing step's id/title to preserve history; write cannot retitle it.
To switch active items, mark the old one completed (or pending to defer it) and the
next one in_progress in the same array. Then share with domios todo submit."#)]
    Write {
        /// JSON array of {id?,content?,status,activeForm?,link?,reason?}; new items require content; id addresses existing items only.
        #[arg(long, value_name = "PATH")]
        from_pad: String,
    },
}
