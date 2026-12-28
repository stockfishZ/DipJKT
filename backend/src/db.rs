use std::collections::hash_map::RandomState;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};

use crate::models::{MistakeCategory, MistakeReport, ReportCreateRequest};
use crate::router::now_iso_utc;

static REPORT_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum DbError {
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    LockPoisoned,
    Join(String),
    InvalidData(String),
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "database directory error: {err}"),
            Self::Sqlite(err) => write!(f, "sqlite error: {err}"),
            Self::LockPoisoned => write!(f, "database mutex was poisoned"),
            Self::Join(msg) => write!(f, "database worker task failed: {msg}"),
            Self::InvalidData(msg) => write!(f, "invalid data in database: {msg}"),
        }
    }
}

impl std::error::Error for DbError {}

impl From<std::io::Error> for DbError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<rusqlite::Error> for DbError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Sqlite(err)
    }
}

#[derive(Clone)]
pub struct ReportStore {
    conn: Arc<Mutex<Connection>>,
}

impl ReportStore {
    /// Open (or create) the SQLite database at `path`, configure WAL + busy timeout,
    /// and run idempotent schema migrations.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, DbError> {
        let path_ref = path.as_ref();
        if path_ref != Path::new(":memory:") {
            if let Some(parent) = path_ref.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
        }

        let conn = Connection::open(path_ref)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS mistake_reports (
                 id TEXT PRIMARY KEY,
                 route_id TEXT,
                 route_summary TEXT,
                 category TEXT NOT NULL,
                 note TEXT NOT NULL,
                 created_at TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_mistake_reports_created_at
                 ON mistake_reports (created_at DESC);",
        )?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// Alias for [`ReportStore::open`].
    pub fn init(path: impl AsRef<Path>) -> Result<Self, DbError> {
        Self::open(path)
    }

    pub async fn insert_report(
        &self,
        req: ReportCreateRequest,
    ) -> Result<(MistakeReport, u64), DbError> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
            let report = MistakeReport {
                id: generate_report_id(),
                route_id: req.route_id,
                route_summary: req.route_summary,
                category: req.category,
                note: req.note,
                created_at: now_iso_utc(),
            };

            let tx = guard.transaction()?;
            tx.execute(
                "INSERT INTO mistake_reports (id, route_id, route_summary, category, note, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    report.id,
                    report.route_id,
                    report.route_summary,
                    report.category.as_str(),
                    report.note,
                    report.created_at,
                ],
            )?;
            let total: i64 =
                tx.query_row("SELECT COUNT(*) FROM mistake_reports", [], |row| row.get(0))?;
            tx.commit()?;

            Ok((report, u64::try_from(total).unwrap_or(0)))
        })
        .await
        .map_err(|err| DbError::Join(err.to_string()))?
    }

    pub async fn count_reports(&self) -> Result<u64, DbError> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
            let total: i64 =
                guard.query_row("SELECT COUNT(*) FROM mistake_reports", [], |row| row.get(0))?;
            Ok(u64::try_from(total).unwrap_or(0))
        })
        .await
        .map_err(|err| DbError::Join(err.to_string()))?
    }

    pub async fn list_reports(&self, limit: usize) -> Result<Vec<MistakeReport>, DbError> {
        let (reports, _) = self.list_reports_with_count(limit).await?;
        Ok(reports)
    }

    pub async fn list_reports_with_count(
        &self,
        limit: usize,
    ) -> Result<(Vec<MistakeReport>, u64), DbError> {
        let conn = Arc::clone(&self.conn);
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
            let total: i64 =
                guard.query_row("SELECT COUNT(*) FROM mistake_reports", [], |row| row.get(0))?;
            let mut stmt = guard.prepare(
                "SELECT id, route_id, route_summary, category, note, created_at
                 FROM mistake_reports
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit_i64], |row| {
                let id: String = row.get(0)?;
                let route_id: Option<String> = row.get(1)?;
                let route_summary: Option<String> = row.get(2)?;
                let category_raw: String = row.get(3)?;
                let note: String = row.get(4)?;
                let created_at: String = row.get(5)?;
                Ok((id, route_id, route_summary, category_raw, note, created_at))
            })?;

            let mut reports = Vec::new();
            for row_res in rows {
                let (id, route_id, route_summary, category_raw, note, created_at) = row_res?;
                let category = MistakeCategory::parse_wire(&category_raw).ok_or_else(|| {
                    DbError::InvalidData(format!("unknown category '{category_raw}'"))
                })?;
                reports.push(MistakeReport {
                    id,
                    route_id,
                    route_summary,
                    category,
                    note,
                    created_at,
                });
            }

            Ok((reports, u64::try_from(total).unwrap_or(0)))
        })
        .await
        .map_err(|err| DbError::Join(err.to_string()))?
    }
}

fn generate_report_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = REPORT_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(millis);
    hasher.write_u64(seq);
    hasher.write_u32(pid);
    let tag = (hasher.finish() & 0xffff) as u16;
    format!("rpt-{millis}-{pid}-{seq}-{tag:04x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn persists_and_lists_reports_newest_first() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db_path = dir.path().join("nested").join("reports.db");

        let store = ReportStore::open(&db_path).expect("open db");
        let (first, count1) = store
            .insert_report(ReportCreateRequest {
                route_id: Some("r-1".to_string()),
                route_summary: Some("Kemang to GI".to_string()),
                category: MistakeCategory::WrongStop,
                note: "Pin is slightly south".to_string(),
            })
            .await
            .expect("insert first");
        assert_eq!(count1, 1);

        let (second, count2) = store
            .insert_report(ReportCreateRequest {
                route_id: None,
                route_summary: None,
                category: MistakeCategory::BadEstimate,
                note: "Walk took longer".to_string(),
            })
            .await
            .expect("insert second");
        assert_eq!(count2, 2);
        assert_ne!(first.id, second.id);
        drop(store);

        let reopened = ReportStore::open(&db_path).expect("reopen db");
        assert_eq!(reopened.count_reports().await.expect("count"), 2);
        let listed = reopened.list_reports(10).await.expect("list");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, second.id);
        assert_eq!(listed[1].id, first.id);
        assert_eq!(listed[1].route_id.as_deref(), Some("r-1"));
    }

    #[tokio::test]
    async fn parameterizes_sql_like_notes_safely() {
        let store = ReportStore::init(":memory:").expect("memory db");
        let payload = "'; DROP TABLE mistake_reports; --";
        let (report, total) = store
            .insert_report(ReportCreateRequest {
                route_id: None,
                route_summary: None,
                category: MistakeCategory::Other,
                note: payload.to_string(),
            })
            .await
            .expect("insert malicious string");
        assert_eq!(total, 1);
        assert_eq!(report.note, payload);
        assert_eq!(store.count_reports().await.expect("count still 1"), 1);
    }
}
