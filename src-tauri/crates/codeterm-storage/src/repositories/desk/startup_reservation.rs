use super::{DeskLayoutNode, DeskRepository, DeskSnapshot};
use crate::error::{sqlite_error, StorageError};
use crate::owner::WriteCx;
use crate::repositories::{to_sql_u64, Committed, Completion, Read};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeskStartupReservation {
    pub team_id: String,
    pub generation: String,
    pub creator_tab_id: String,
    pub member_tab_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeskStartupReservationState {
    pub reservation: DeskStartupReservation,
    pub retired: bool,
}

impl DeskStartupReservation {
    pub(super) fn validate(&self) -> Result<usize, StorageError> {
        let valid_id = |id: &str| !id.is_empty() && id.trim() == id && id.len() <= 256;
        if !valid_id(&self.team_id)
            || !valid_id(&self.generation)
            || !valid_id(&self.creator_tab_id)
            || self.member_tab_ids.is_empty()
            || self.member_tab_ids.len() > 2
            || self.member_tab_ids.iter().any(|id| !valid_id(id))
            || self.member_tab_ids.iter().collect::<HashSet<_>>().len() != self.member_tab_ids.len()
        {
            return Err(StorageError::invalid(
                "startup Team reservation",
                "invalid identity",
            ));
        }
        Ok(self.team_id.len()
            + self.generation.len()
            + self.creator_tab_id.len()
            + self.member_tab_ids.iter().map(String::len).sum::<usize>())
    }

    pub(super) fn matches_members(&self, snapshot: &DeskSnapshot) -> bool {
        fn collect<'a>(
            node: &'a DeskLayoutNode,
            team_id: &str,
            members: &mut HashSet<&'a str>,
        ) -> bool {
            match node {
                DeskLayoutNode::Leaf { tab_id, fields, .. } => {
                    if fields
                        .values
                        .get("team_id")
                        .and_then(|value| value.as_str())
                        == Some(team_id)
                    {
                        return members.insert(tab_id);
                    }
                    true
                }
                DeskLayoutNode::Split { children, .. } => children
                    .iter()
                    .all(|child| collect(child, team_id, members)),
            }
        }

        let mut members = HashSet::new();
        for workspace in &snapshot.workspaces {
            for tab in &workspace.tabs {
                if !collect(&tab.layout, &self.team_id, &mut members) {
                    return false;
                }
            }
        }
        members.len() == self.member_tab_ids.len()
            && self
                .member_tab_ids
                .iter()
                .all(|id| members.contains(id.as_str()))
    }

    pub(super) fn has_no_previous_members(&self, snapshot: &DeskSnapshot) -> bool {
        fn contains_team(node: &DeskLayoutNode, team_id: &str) -> bool {
            match node {
                DeskLayoutNode::Leaf { fields, .. } => {
                    fields
                        .values
                        .get("team_id")
                        .and_then(|value| value.as_str())
                        == Some(team_id)
                }
                DeskLayoutNode::Split { children, .. } => {
                    children.iter().any(|child| contains_team(child, team_id))
                }
            }
        }

        !snapshot.workspaces.iter().any(|workspace| {
            workspace
                .tabs
                .iter()
                .any(|tab| contains_team(&tab.layout, &self.team_id))
        })
    }
}

impl DeskRepository {
    pub fn startup_reservation(
        &self,
        team_id: String,
    ) -> Completion<Read<Option<DeskStartupReservationState>>> {
        self.storage.submit_read(move |cx| load(cx.conn, &team_id))
    }

    pub fn retire_startup_reservation(
        &self,
        team_id: String,
        generation: String,
    ) -> Completion<Committed<()>> {
        let cost = team_id.len() + generation.len();
        self.storage.submit_mutation(cost, move |cx| {
            let current = load(cx.conn, &team_id)?.ok_or_else(|| StorageError::NotFound {
                entity: format!("startup Team reservation {team_id}"),
            })?;
            if current.reservation.generation != generation {
                return Err(StorageError::invalid(
                    "startup Team reservation",
                    "generation changed",
                ));
            }
            if !current.retired {
                cx.write(
                    "UPDATE team_startup_reservations SET retired = 1, revision = ?3 \
                     WHERE team_id = ?1 AND generation = ?2 AND retired = 0",
                    params![
                        team_id,
                        generation,
                        to_sql_u64("reservation revision", cx.revision.0)?
                    ],
                )?;
            }
            Ok(())
        })
    }
}

pub(super) fn insert(
    cx: &mut WriteCx<'_>,
    reservation: &DeskStartupReservation,
) -> Result<(), StorageError> {
    let members = serde_json::to_string(&reservation.member_tab_ids)
        .map_err(|error| StorageError::invalid("startup Team reservation", error.to_string()))?;
    cx.write(
        "INSERT INTO team_startup_reservations \
         (team_id, generation, creator_tab_id, member_tab_ids_json, retired, revision) \
         VALUES (?1, ?2, ?3, ?4, 0, ?5)",
        params![
            reservation.team_id,
            reservation.generation,
            reservation.creator_tab_id,
            members,
            to_sql_u64("reservation revision", cx.revision.0)?,
        ],
    )?;
    Ok(())
}

fn load(
    conn: &Connection,
    team_id: &str,
) -> Result<Option<DeskStartupReservationState>, StorageError> {
    let row: Option<(String, String, String, bool)> = conn
        .query_row(
            "SELECT generation, creator_tab_id, member_tab_ids_json, retired \
             FROM team_startup_reservations WHERE team_id = ?1",
            [team_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|error| sqlite_error("read startup Team reservation", error))?;
    row.map(|(generation, creator_tab_id, members, retired)| {
        let member_tab_ids =
            serde_json::from_str(&members).map_err(|error| StorageError::Corrupt {
                detail: format!("invalid startup Team reservation members: {error}"),
            })?;
        let reservation = DeskStartupReservation {
            team_id: team_id.to_string(),
            generation,
            creator_tab_id,
            member_tab_ids,
        };
        reservation
            .validate()
            .map_err(|error| StorageError::Corrupt {
                detail: format!("invalid startup Team reservation: {error}"),
            })?;
        Ok(DeskStartupReservationState {
            reservation,
            retired,
        })
    })
    .transpose()
}
