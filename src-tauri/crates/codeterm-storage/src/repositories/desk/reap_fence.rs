use super::{DeskLayoutNode, DeskSnapshot};
use crate::error::{sqlite_error, StorageError};
use rusqlite::{Connection, OptionalExtension};
use std::collections::HashSet;

pub(super) fn reject_fenced_references(
    conn: &Connection,
    snapshot: &DeskSnapshot,
) -> Result<(), StorageError> {
    let has_fences: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM team_reap_fences)", [], |row| {
            row.get(0)
        })
        .map_err(|error| sqlite_error("inspect Team reap fences", error))?;
    if !has_fences {
        return Ok(());
    }

    fn collect<'a>(node: &'a DeskLayoutNode, ids: &mut HashSet<&'a str>) {
        match node {
            DeskLayoutNode::Leaf { fields, .. } => {
                if let Some(team_id) = fields.values.get("team_id").and_then(|id| id.as_str()) {
                    ids.insert(team_id);
                }
            }
            DeskLayoutNode::Split { children, .. } => {
                for child in children {
                    collect(child, ids);
                }
            }
        }
    }

    let mut ids: HashSet<&str> = snapshot.teams.iter().map(|team| team.id.as_str()).collect();
    for workspace in &snapshot.workspaces {
        for tab in &workspace.tabs {
            collect(&tab.layout, &mut ids);
        }
    }
    let json = serde_json::to_string(&ids)
        .map_err(|error| StorageError::invalid("Team reap fence", error.to_string()))?;
    let fenced: Option<String> = conn
        .query_row(
            "SELECT fences.team_id FROM team_reap_fences AS fences \
             JOIN json_each(?1) AS ids ON ids.value = fences.team_id LIMIT 1",
            [json],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sqlite_error("check Team reap fence", error))?;
    if let Some(team_id) = fenced {
        return Err(StorageError::invalid(
            "Team reap fence",
            format!("snapshot references reaped Team {team_id}"),
        ));
    }
    Ok(())
}
