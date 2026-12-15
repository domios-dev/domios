use crate::agent::chat_types::ChatMsg;
use crate::service::tab_chat::chatbackend_history::compact_origin_path;
use codeterm_util::private_file;
use serde::{Deserialize, Serialize};
use std::{io, path::Path};

pub(crate) const AUTO_COMPACT_CONTEXT: &str = "auto_compact";
const MAX_IDS: usize = 128;
const MAX_RECORD_BYTES: usize = 64 * 1024;

#[derive(Default, Serialize, Deserialize)]
struct UntypedCompactions {
    ids: Vec<String>,
}

impl UntypedCompactions {
    fn read(path: &Path) -> io::Result<Self> {
        let file = private_file::open_owner_only(path, MAX_RECORD_BYTES as u64)?;
        Ok(serde_json::from_reader(file)?)
    }

    fn write(&self, path: &Path) -> io::Result<()> {
        let bytes = serde_json::to_vec(self)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other(
                "Compaction origin record exceeds its size bound",
            ));
        }
        private_file::write_atomic(path, &bytes)
    }

    fn record_at(path: &Path, item_id: &str) -> io::Result<()> {
        if item_id.trim().is_empty() {
            return Ok(());
        }
        let mut current = match Self::read(path) {
            Ok(existing) => existing,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Self::default(),
            Err(error) => return Err(error),
        };
        if current.ids.iter().any(|existing| existing == item_id) {
            return Ok(());
        }
        current.ids.push(item_id.to_owned());
        if current.ids.len() > MAX_IDS {
            let overflow = current.ids.len() - MAX_IDS;
            current.ids.drain(..overflow);
        }
        current.write(path)
    }

    fn apply(&self, rows: &mut [ChatMsg]) {
        if self.ids.is_empty() {
            return;
        }
        for row in rows {
            if row.system_subtype.as_deref() == Some("compact_boundary")
                && self.ids.iter().any(|id| id == &row.id)
            {
                row.from_context = Some(AUTO_COMPACT_CONTEXT.to_owned());
            }
        }
    }
}

pub(crate) fn record(provider: &str, session: &str, item_id: &str) {
    let path = compact_origin_path(provider, session);
    if let Err(error) = UntypedCompactions::record_at(&path, item_id) {
        log::warn!("[runtime-transcript] compaction origin could not be saved: {error}");
    }
}

pub(super) fn restore(provider: &str, session: &str, rows: &mut [ChatMsg]) {
    let path = compact_origin_path(provider, session);
    match UntypedCompactions::read(&path) {
        Ok(origin) => origin.apply(rows),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => {
            log::warn!("[runtime-transcript] compaction origin could not be restored: {error}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn untyped_compaction_ids_restore_auto_compact_context_only_on_matching_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("compact.json");
        UntypedCompactions::record_at(&path, "b-auto").unwrap();
        let mut rows = vec![
            ChatMsg {
                id: "b-typed".into(),
                kind: "system".into(),
                system_subtype: Some("compact_boundary".into()),
                ..Default::default()
            },
            ChatMsg {
                id: "b-auto".into(),
                kind: "system".into(),
                system_subtype: Some("compact_boundary".into()),
                ..Default::default()
            },
        ];
        UntypedCompactions::read(&path).unwrap().apply(&mut rows);
        assert_eq!(rows[0].from_context, None);
        assert_eq!(rows[1].from_context.as_deref(), Some(AUTO_COMPACT_CONTEXT));
    }
}
