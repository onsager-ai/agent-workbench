//! Bound the reads of T3's local SQLite projection.

use rusqlite::{params_from_iter, types::ValueRef, Connection, OpenFlags};
use std::{path::Path, time::Duration};

pub(super) struct Database(Connection);

impl Database {
    pub(super) fn open(path: &Path) -> Result<Self, ()> {
        let connection = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| ())?;
        connection
            .busy_timeout(Duration::from_millis(100))
            .map_err(|_| ())?;
        connection
            .execute_batch("PRAGMA trusted_schema = OFF; BEGIN;")
            .map_err(|_| ())?;
        Ok(Self(connection))
    }

    #[cfg(test)]
    pub(super) fn create(path: &Path) -> Result<Self, ()> {
        Connection::open(path).map(Self).map_err(|_| ())
    }

    // SQL is internal, and externally supplied identifiers and prompt matches
    // are parameters. Callers request only the first column of an observation.
    pub(super) fn query(
        &self,
        sql: &str,
        args: &[Option<&str>],
        max_rows: usize,
    ) -> Result<Vec<String>, ()> {
        let mut statement = self.0.prepare(sql).map_err(|_| ())?;
        let mut cursor = statement
            .query(params_from_iter(args.iter()))
            .map_err(|_| ())?;
        let mut rows = Vec::new();
        while let Some(row) = cursor.next().map_err(|_| ())? {
            if rows.len() >= max_rows {
                return Err(());
            }
            let value = match row.get_ref(0).map_err(|_| ())? {
                ValueRef::Text(bytes) if bytes.len() <= 65_536 => {
                    std::str::from_utf8(bytes).map_err(|_| ())?.to_owned()
                }
                ValueRef::Integer(number) => number.to_string(),
                _ => return Err(()),
            };
            rows.push(value);
        }
        Ok(rows)
    }

    pub(super) fn json(
        &self,
        sql: &str,
        args: &[Option<&str>],
        max_rows: usize,
    ) -> Result<Vec<serde_json::Value>, ()> {
        self.query(sql, args, max_rows)?
            .iter()
            .map(|row| serde_json::from_str(row).map_err(|_| ()))
            .collect()
    }
}
