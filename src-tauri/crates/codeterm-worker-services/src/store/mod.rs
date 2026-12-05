mod crud;
mod schema;
#[cfg(test)]
mod tests;
mod types;

pub use schema::{compact_service_health, init_schema, migrate_schema, SCHEMA_VERSION};
pub use types::*;

use parking_lot::Mutex;
use rusqlite::Connection;
use std::path::Path;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;

pub struct ServicesStore {
    conn: Arc<Mutex<Connection>>,
    health_writes: AtomicU64,
}

impl ServicesStore {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute("PRAGMA foreign_keys = ON", [])?;
        // A rollback journal creates and deletes a file on every probe commit.
        conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
        init_schema(&conn)?;
        migrate_schema(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            health_writes: AtomicU64::new(0),
        })
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn open_in_memory() -> rusqlite::Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute("PRAGMA foreign_keys = ON", [])?;
        init_schema(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            health_writes: AtomicU64::new(0),
        })
    }

    pub fn conn(&self) -> Arc<Mutex<Connection>> {
        self.conn.clone()
    }
}
