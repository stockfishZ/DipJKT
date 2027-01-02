use std::collections::hash_map::RandomState;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::config::AppConfig;
use crate::models::{MistakeCategory, MistakeReport, ReportCreateRequest};
use crate::router::now_iso_utc;

const TURSO_USER_AGENT: &str = "DipJKT-Vercel/1.0";
const TURSO_TIMEOUT_SECS: u64 = 10;

const CREATE_TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS mistake_reports (
    id TEXT PRIMARY KEY,
    route_id TEXT,
    route_summary TEXT,
    category TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL
)";

const CREATE_INDEX_SQL: &str = "CREATE INDEX IF NOT EXISTS idx_mistake_reports_created_at
    ON mistake_reports (created_at DESC)";

const INSERT_REPORT_SQL: &str =
    "INSERT INTO mistake_reports (id, route_id, route_summary, category, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)";

const COUNT_REPORTS_SQL: &str = "SELECT COUNT(*) FROM mistake_reports";

const LIST_REPORTS_SQL: &str = "SELECT id, route_id, route_summary, category, note, created_at
     FROM mistake_reports
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?";

static REPORT_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum DbError {
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    LockPoisoned,
    Join(String),
    InvalidData(String),
    Remote(String),
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "database directory error: {err}"),
            Self::Sqlite(err) => write!(f, "sqlite error: {err}"),
            Self::LockPoisoned => write!(f, "database mutex was poisoned"),
            Self::Join(msg) => write!(f, "database worker task failed: {msg}"),
            Self::InvalidData(msg) => write!(f, "invalid data in database: {msg}"),
            Self::Remote(msg) => write!(f, "remote database error: {msg}"),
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
enum ReportStoreBackend {
    Sqlite(Arc<Mutex<Connection>>),
    Turso(TursoClient),
}

#[derive(Clone)]
struct TursoClient {
    client: reqwest::Client,
    pipeline_url: String,
    auth_token: Arc<str>,
}

impl TursoClient {
    fn new(url: &str, auth_token: &str) -> Result<Self, DbError> {
        let pipeline_url = normalize_turso_pipeline_url(url)?;
        let token = auth_token.trim();
        if token.is_empty() {
            return Err(DbError::InvalidData(
                "TURSO_AUTH_TOKEN must not be empty".to_string(),
            ));
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(TURSO_TIMEOUT_SECS))
            .user_agent(TURSO_USER_AGENT)
            .build()
            .map_err(|err| DbError::Remote(format!("failed to build HTTP client: {err}")))?;

        Ok(Self {
            client,
            pipeline_url,
            auth_token: Arc::from(token),
        })
    }

    async fn execute_pipeline(&self, requests: Vec<Value>) -> Result<Vec<Value>, DbError> {
        let expected_len = requests.len();
        let body = json!({ "requests": requests });
        let response = self
            .client
            .post(&self.pipeline_url)
            .bearer_auth(self.auth_token.as_ref())
            .json(&body)
            .send()
            .await
            .map_err(|err| {
                DbError::Remote(format!("Turso request failed: {}", err.without_url()))
            })?;

        let status = response.status();
        if !status.is_success() {
            let body_text = response.text().await.unwrap_or_default();
            let snippet = truncate_chars(body_text.trim(), 240);
            return Err(DbError::Remote(if snippet.is_empty() {
                format!("Turso pipeline HTTP error {status}")
            } else {
                format!("Turso pipeline HTTP error {status}: {snippet}")
            }));
        }

        let payload: Value = response.json().await.map_err(|err| {
            DbError::Remote(format!(
                "invalid Turso pipeline JSON: {}",
                err.without_url()
            ))
        })?;
        let results = payload
            .get("results")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                DbError::Remote("Turso pipeline response missing 'results' array".to_string())
            })?;

        if results.len() != expected_len {
            return Err(DbError::Remote(format!(
                "Turso pipeline returned {} results, expected {expected_len}",
                results.len()
            )));
        }

        for (idx, item) in results.iter().enumerate() {
            match item.get("type").and_then(Value::as_str) {
                Some("ok") => {}
                Some("error") => {
                    let message = item
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .or_else(|| item.get("error").and_then(Value::as_str))
                        .unwrap_or("unknown Turso SQL error");
                    return Err(DbError::Remote(format!(
                        "Turso error at request {idx}: {message}"
                    )));
                }
                other => {
                    return Err(DbError::Remote(format!(
                        "unexpected Turso result type {other:?} at request {idx}"
                    )));
                }
            }
        }

        Ok(results.clone())
    }
}

/// Normalize a Turso/libSQL URL into its Hrana v2 HTTP pipeline endpoint (`.../v2/pipeline`).
pub fn normalize_turso_pipeline_url(raw: &str) -> Result<String, DbError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (scheme, rest) = trimmed.split_once("://").ok_or_else(|| {
        DbError::InvalidData(
            "TURSO_DATABASE_URL must include a scheme (libsql://, turso://, https://, or http://)"
                .to_string(),
        )
    })?;

    let http_scheme = match scheme.to_ascii_lowercase().as_str() {
        "libsql" | "turso" | "https" => "https",
        "http" => "http",
        other => {
            return Err(DbError::InvalidData(format!(
                "unsupported TURSO_DATABASE_URL scheme '{other}'"
            )));
        }
    };

    let rest = rest.trim_end_matches('/');
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || rest.chars().any(char::is_whitespace) || rest.contains(['?', '#']) {
        return Err(DbError::InvalidData(
            "TURSO_DATABASE_URL must contain a valid non-empty host".to_string(),
        ));
    }

    if http_scheme == "http" && !is_loopback_authority(authority) {
        return Err(DbError::InvalidData(
            "TURSO_DATABASE_URL must use libsql://, turso://, or https:// for non-local hosts"
                .to_string(),
        ));
    }

    let base = rest
        .strip_suffix("/v2/pipeline")
        .unwrap_or(rest)
        .trim_end_matches('/');
    if base.is_empty() {
        return Err(DbError::InvalidData(
            "TURSO_DATABASE_URL must contain a valid non-empty host".to_string(),
        ));
    }

    Ok(format!("{http_scheme}://{base}/v2/pipeline"))
}

fn is_loopback_authority(authority: &str) -> bool {
    if authority.contains('@') {
        return false;
    }
    let host = if let Some(rest) = authority.strip_prefix('[') {
        let Some((ipv6, after)) = rest.split_once(']') else {
            return false;
        };
        if !after.is_empty() && !after.starts_with(':') {
            return false;
        }
        return ipv6 == "::1";
    } else {
        authority.split_once(':').map_or(authority, |(h, _)| h)
    };
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1"
}

#[derive(Clone)]
pub struct ReportStore {
    backend: ReportStoreBackend,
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
        let schema_sql = format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;
             {CREATE_TABLE_SQL};
             {CREATE_INDEX_SQL};"
        );
        conn.execute_batch(&schema_sql)?;

        Ok(Self {
            backend: ReportStoreBackend::Sqlite(Arc::new(Mutex::new(conn))),
        })
    }

    /// Connect to Turso via its Hrana v2 HTTP pipeline API and run idempotent schema migrations.
    pub async fn open_turso(url: &str, auth_token: &str) -> Result<Self, DbError> {
        let client = TursoClient::new(url, auth_token)?;
        let requests = vec![
            build_execute_request(CREATE_TABLE_SQL, vec![]),
            build_execute_request(CREATE_INDEX_SQL, vec![]),
            json!({ "type": "close" }),
        ];
        client.execute_pipeline(requests).await?;
        Ok(Self {
            backend: ReportStoreBackend::Turso(client),
        })
    }

    /// Open Turso when both Turso settings are configured, otherwise open local SQLite.
    pub async fn from_config(config: &AppConfig) -> Result<Self, DbError> {
        match (&config.turso_url, &config.turso_auth_token) {
            (Some(url), Some(token)) => Self::open_turso(url, token).await,
            (None, None) => Self::open(&config.db_path),
            _ => Err(DbError::InvalidData(
                "both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be configured together"
                    .to_string(),
            )),
        }
    }

    /// Alias for [`ReportStore::open`].
    pub fn init(path: impl AsRef<Path>) -> Result<Self, DbError> {
        Self::open(path)
    }

    pub async fn insert_report(
        &self,
        req: ReportCreateRequest,
    ) -> Result<(MistakeReport, u64), DbError> {
        let report = MistakeReport {
            id: generate_report_id(),
            route_id: req.route_id,
            route_summary: req.route_summary,
            category: req.category,
            note: req.note,
            created_at: now_iso_utc(),
        };

        match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let mut guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    let tx = guard.transaction()?;
                    tx.execute(
                        INSERT_REPORT_SQL,
                        params![
                            report.id,
                            report.route_id,
                            report.route_summary,
                            report.category.as_str(),
                            report.note,
                            report.created_at,
                        ],
                    )?;
                    let total: i64 = tx.query_row(COUNT_REPORTS_SQL, [], |row| row.get(0))?;
                    tx.commit()?;

                    Ok((report, u64::try_from(total).unwrap_or(0)))
                })
                .await
                .map_err(|err| DbError::Join(err.to_string()))?
            }
            ReportStoreBackend::Turso(client) => {
                let requests = vec![
                    build_execute_request(
                        INSERT_REPORT_SQL,
                        vec![
                            hrana_text(&report.id),
                            hrana_opt_text(report.route_id.as_deref()),
                            hrana_opt_text(report.route_summary.as_deref()),
                            hrana_text(report.category.as_str()),
                            hrana_text(&report.note),
                            hrana_text(&report.created_at),
                        ],
                    ),
                    build_execute_request(COUNT_REPORTS_SQL, vec![]),
                    json!({ "type": "close" }),
                ];
                let results = client.execute_pipeline(requests).await?;
                let total = parse_count_from_result(&results[1], 1)?;
                Ok((report, total))
            }
        }
    }

    pub async fn count_reports(&self) -> Result<u64, DbError> {
        match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    let total: i64 = guard.query_row(COUNT_REPORTS_SQL, [], |row| row.get(0))?;
                    Ok(u64::try_from(total).unwrap_or(0))
                })
                .await
                .map_err(|err| DbError::Join(err.to_string()))?
            }
            ReportStoreBackend::Turso(client) => {
                let requests = vec![
                    build_execute_request(COUNT_REPORTS_SQL, vec![]),
                    json!({ "type": "close" }),
                ];
                let results = client.execute_pipeline(requests).await?;
                parse_count_from_result(&results[0], 0)
            }
        }
    }

    pub async fn list_reports(&self, limit: usize) -> Result<Vec<MistakeReport>, DbError> {
        let (reports, _) = self.list_reports_with_count(limit).await?;
        Ok(reports)
    }

    pub async fn list_reports_with_count(
        &self,
        limit: usize,
    ) -> Result<(Vec<MistakeReport>, u64), DbError> {
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    let total: i64 = guard.query_row(COUNT_REPORTS_SQL, [], |row| row.get(0))?;
                    let mut stmt = guard.prepare(LIST_REPORTS_SQL)?;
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
                        let (id, route_id, route_summary, category_raw, note, created_at) =
                            row_res?;
                        let category =
                            MistakeCategory::parse_wire(&category_raw).ok_or_else(|| {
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
            ReportStoreBackend::Turso(client) => {
                let requests = vec![
                    build_execute_request(COUNT_REPORTS_SQL, vec![]),
                    build_execute_request(LIST_REPORTS_SQL, vec![hrana_integer(limit_i64)]),
                    json!({ "type": "close" }),
                ];
                let results = client.execute_pipeline(requests).await?;
                let total = parse_count_from_result(&results[0], 0)?;
                let rows = pipeline_rows(&results[1], 1)?;

                let mut reports = Vec::with_capacity(rows.len());
                for row in rows {
                    let cells = row.as_array().ok_or_else(|| {
                        DbError::InvalidData("expected row array in Turso result".to_string())
                    })?;
                    if cells.len() < 6 {
                        return Err(DbError::InvalidData(format!(
                            "expected at least 6 columns in mistake_reports row, got {}",
                            cells.len()
                        )));
                    }
                    let id = decode_text_cell(&cells[0], "id")?;
                    let route_id = decode_opt_text_cell(&cells[1], "route_id")?;
                    let route_summary = decode_opt_text_cell(&cells[2], "route_summary")?;
                    let category_raw = decode_text_cell(&cells[3], "category")?;
                    let note = decode_text_cell(&cells[4], "note")?;
                    let created_at = decode_text_cell(&cells[5], "created_at")?;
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

                Ok((reports, total))
            }
        }
    }
}

fn build_execute_request(sql: &str, args: Vec<Value>) -> Value {
    if args.is_empty() {
        json!({
            "type": "execute",
            "stmt": { "sql": sql }
        })
    } else {
        json!({
            "type": "execute",
            "stmt": { "sql": sql, "args": args }
        })
    }
}

fn hrana_text(value: &str) -> Value {
    json!({ "type": "text", "value": value })
}

fn hrana_opt_text(value: Option<&str>) -> Value {
    match value {
        Some(v) => hrana_text(v),
        None => json!({ "type": "null" }),
    }
}

fn hrana_integer(value: i64) -> Value {
    json!({ "type": "integer", "value": value.to_string() })
}

fn pipeline_rows(result_entry: &Value, req_idx: usize) -> Result<&[Value], DbError> {
    result_entry
        .pointer("/response/result/rows")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| {
            DbError::Remote(format!(
                "Turso result at index {req_idx} missing '/response/result/rows'"
            ))
        })
}

fn parse_count_from_result(result_entry: &Value, req_idx: usize) -> Result<u64, DbError> {
    let rows = pipeline_rows(result_entry, req_idx)?;
    let cell = rows
        .first()
        .and_then(Value::as_array)
        .and_then(|row| row.first())
        .ok_or_else(|| DbError::InvalidData("COUNT(*) query returned no rows".to_string()))?;
    let total = decode_i64_cell(cell, "count")?;
    Ok(u64::try_from(total).unwrap_or(0))
}

fn decode_text_cell(cell: &Value, col: &str) -> Result<String, DbError> {
    if cell.get("type").and_then(Value::as_str) != Some("text") {
        return Err(DbError::InvalidData(format!(
            "expected text cell for column '{col}', got {cell}"
        )));
    }
    cell.get("value")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| DbError::InvalidData(format!("missing text value for column '{col}'")))
}

fn decode_opt_text_cell(cell: &Value, col: &str) -> Result<Option<String>, DbError> {
    match cell.get("type").and_then(Value::as_str) {
        Some("null") => Ok(None),
        Some("text") => decode_text_cell(cell, col).map(Some),
        _ => Err(DbError::InvalidData(format!(
            "expected text or null cell for column '{col}', got {cell}"
        ))),
    }
}

fn decode_i64_cell(cell: &Value, col: &str) -> Result<i64, DbError> {
    if cell.get("type").and_then(Value::as_str) != Some("integer") {
        return Err(DbError::InvalidData(format!(
            "expected integer cell for column '{col}', got {cell}"
        )));
    }
    match cell.get("value") {
        Some(Value::String(s)) => s.parse::<i64>().map_err(|_| {
            DbError::InvalidData(format!("invalid integer string '{s}' for column '{col}'"))
        }),
        Some(Value::Number(n)) => n.as_i64().ok_or_else(|| {
            DbError::InvalidData(format!(
                "integer value '{n}' out of range for column '{col}'"
            ))
        }),
        other => Err(DbError::InvalidData(format!(
            "missing or invalid integer value {other:?} for column '{col}'"
        ))),
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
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

    #[test]
    fn normalizes_turso_pipeline_urls() {
        assert_eq!(
            normalize_turso_pipeline_url("libsql://my-db.turso.io").unwrap(),
            "https://my-db.turso.io/v2/pipeline"
        );
        assert_eq!(
            normalize_turso_pipeline_url("  TURSO://my-db.turso.io///  ").unwrap(),
            "https://my-db.turso.io/v2/pipeline"
        );
        assert_eq!(
            normalize_turso_pipeline_url("https://my-db.turso.io/v2/pipeline/").unwrap(),
            "https://my-db.turso.io/v2/pipeline"
        );
        assert_eq!(
            normalize_turso_pipeline_url("http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080/v2/pipeline"
        );
        assert_eq!(
            normalize_turso_pipeline_url("http://localhost:8080").unwrap(),
            "http://localhost:8080/v2/pipeline"
        );
        assert_eq!(
            normalize_turso_pipeline_url("http://[::1]:8080").unwrap(),
            "http://[::1]:8080/v2/pipeline"
        );
        assert!(normalize_turso_pipeline_url("http://example.com").is_err());
        assert!(normalize_turso_pipeline_url("http://example.com:8080").is_err());
        assert!(normalize_turso_pipeline_url("http://localhost@example.com").is_err());
        assert!(normalize_turso_pipeline_url("http://127.0.0.1.evil.com").is_err());
        assert!(normalize_turso_pipeline_url("http://[::1]evil.com").is_err());
        assert!(normalize_turso_pipeline_url("postgres://my-db.turso.io").is_err());
        assert!(normalize_turso_pipeline_url("my-db.turso.io").is_err());
        assert!(normalize_turso_pipeline_url("libsql://").is_err());
        assert!(normalize_turso_pipeline_url("https:///v2/pipeline").is_err());
        assert!(normalize_turso_pipeline_url("https://my-db.turso.io?token=abc").is_err());
    }

    #[test]
    fn decodes_hrana_integer_string_and_number_cells() {
        assert_eq!(
            decode_i64_cell(&json!({ "type": "integer", "value": "5" }), "count").unwrap(),
            5
        );
        assert_eq!(
            decode_i64_cell(&json!({ "type": "integer", "value": 7 }), "count").unwrap(),
            7
        );
        assert!(decode_i64_cell(&json!({ "type": "text", "value": "5" }), "count").is_err());
        assert!(decode_i64_cell(&json!({ "type": "integer", "value": "nope" }), "count").is_err());
    }

    #[derive(Clone)]
    struct MockTursoState {
        conn: Arc<Mutex<Connection>>,
        captured: Arc<Mutex<Vec<Value>>>,
        expected_token: String,
    }

    async fn mock_turso_pipeline(
        axum::extract::State(state): axum::extract::State<MockTursoState>,
        headers: axum::http::HeaderMap,
        axum::Json(payload): axum::Json<Value>,
    ) -> (axum::http::StatusCode, axum::Json<Value>) {
        let expected_auth = format!("Bearer {}", state.expected_token);
        if headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            != Some(expected_auth.as_str())
        {
            return (
                axum::http::StatusCode::UNAUTHORIZED,
                axum::Json(json!({ "error": "unauthorized" })),
            );
        }

        state
            .captured
            .lock()
            .expect("captured lock")
            .push(payload.clone());

        let requests = payload["requests"].as_array().expect("requests array");
        let conn = state.conn.lock().expect("mock db lock");
        let mut results = Vec::with_capacity(requests.len());

        for req in requests {
            match req["type"].as_str() {
                Some("close") => {
                    results.push(json!({ "type": "ok", "response": { "type": "close" } }));
                }
                Some("execute") => {
                    let sql = req["stmt"]["sql"].as_str().expect("sql string");
                    let args_val = req["stmt"].get("args").and_then(Value::as_array);
                    let mut rusqlite_args: Vec<rusqlite::types::Value> = Vec::new();
                    if let Some(args) = args_val {
                        for arg in args {
                            match arg["type"].as_str() {
                                Some("text") => rusqlite_args.push(rusqlite::types::Value::Text(
                                    arg["value"].as_str().expect("text arg").to_string(),
                                )),
                                Some("integer") => {
                                    let n: i64 = arg["value"]
                                        .as_str()
                                        .expect("Hrana v2 requires integer args as decimal strings")
                                        .parse()
                                        .expect("valid integer string");
                                    rusqlite_args.push(rusqlite::types::Value::Integer(n));
                                }
                                Some("null") => rusqlite_args.push(rusqlite::types::Value::Null),
                                other => panic!("unexpected arg type: {other:?}"),
                            }
                        }
                    }

                    if sql.trim_start().to_ascii_uppercase().starts_with("SELECT") {
                        let mut stmt = match conn.prepare(sql) {
                            Ok(s) => s,
                            Err(err) => {
                                results.push(json!({
                                    "type": "error",
                                    "error": { "message": err.to_string(), "code": "SQLITE_ERROR" }
                                }));
                                continue;
                            }
                        };
                        let col_count = stmt.column_count();
                        let rows_res = stmt.query_map(
                            rusqlite::params_from_iter(rusqlite_args.iter()),
                            |row| {
                                let mut cells = Vec::with_capacity(col_count);
                                for idx in 0..col_count {
                                    let val = row.get_ref(idx)?;
                                    let cell = match val {
                                        rusqlite::types::ValueRef::Null => {
                                            json!({ "type": "null" })
                                        }
                                        rusqlite::types::ValueRef::Integer(n) => {
                                            json!({ "type": "integer", "value": n.to_string() })
                                        }
                                        rusqlite::types::ValueRef::Text(bytes) => json!({
                                            "type": "text",
                                            "value": String::from_utf8_lossy(bytes).to_string()
                                        }),
                                        other => panic!("unexpected column value: {other:?}"),
                                    };
                                    cells.push(cell);
                                }
                                Ok(Value::Array(cells))
                            },
                        );
                        let rows: Vec<Value> = rows_res
                            .expect("select query")
                            .map(|r| r.expect("row"))
                            .collect();
                        results.push(json!({
                            "type": "ok",
                            "response": {
                                "type": "execute",
                                "result": { "cols": [], "rows": rows }
                            }
                        }));
                    } else {
                        match conn.execute(sql, rusqlite::params_from_iter(rusqlite_args.iter())) {
                            Ok(affected) => results.push(json!({
                                "type": "ok",
                                "response": {
                                    "type": "execute",
                                    "result": {
                                        "cols": [],
                                        "rows": [],
                                        "affected_row_count": affected
                                    }
                                }
                            })),
                            Err(err) => results.push(json!({
                                "type": "error",
                                "error": { "message": err.to_string(), "code": "SQLITE_ERROR" }
                            })),
                        }
                    }
                }
                other => panic!("unexpected request type: {other:?}"),
            }
        }

        (
            axum::http::StatusCode::OK,
            axum::Json(json!({ "results": results })),
        )
    }

    async fn mock_turso_error_pipeline() -> axum::Json<Value> {
        axum::Json(json!({
            "results": [
                {
                    "type": "error",
                    "error": { "message": "table mistake_reports missing", "code": "SQLITE_ERROR" }
                },
                { "type": "ok", "response": { "type": "execute", "result": { "cols": [], "rows": [] } } },
                { "type": "ok", "response": { "type": "close" } }
            ]
        }))
    }

    #[tokio::test]
    async fn turso_store_round_trips_and_surfaces_remote_errors() {
        let captured = Arc::new(Mutex::new(Vec::new()));
        let state = MockTursoState {
            conn: Arc::new(Mutex::new(Connection::open_in_memory().expect("mock db"))),
            captured: Arc::clone(&captured),
            expected_token: "test-secret-token".to_string(),
        };
        let app = axum::Router::new()
            .route("/v2/pipeline", axum::routing::post(mock_turso_pipeline))
            .route(
                "/err/v2/pipeline",
                axum::routing::post(mock_turso_error_pipeline),
            )
            .with_state(state);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock listener");
        let addr = listener.local_addr().expect("mock local addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://{addr}");
        let store = ReportStore::open_turso(&base_url, "test-secret-token")
            .await
            .expect("open turso store");

        let sql_like_note = "'; DROP TABLE mistake_reports; --";
        let (first, count1) = store
            .insert_report(ReportCreateRequest {
                route_id: None,
                route_summary: None,
                category: MistakeCategory::Other,
                note: sql_like_note.to_string(),
            })
            .await
            .expect("insert first turso report");
        assert_eq!(count1, 1);
        assert_eq!(first.note, sql_like_note);
        assert_eq!(first.route_id, None);

        let (second, count2) = store
            .insert_report(ReportCreateRequest {
                route_id: Some("r-turso-2".to_string()),
                route_summary: Some("Blok M to Kota".to_string()),
                category: MistakeCategory::WrongStop,
                note: "Moved gate".to_string(),
            })
            .await
            .expect("insert second turso report");
        assert_eq!(count2, 2);

        assert_eq!(store.count_reports().await.expect("count reports"), 2);

        let (listed, total) = store
            .list_reports_with_count(10)
            .await
            .expect("list turso reports");
        assert_eq!(total, 2);
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, second.id);
        assert_eq!(listed[0].route_id.as_deref(), Some("r-turso-2"));
        assert_eq!(listed[1].id, first.id);
        assert_eq!(listed[1].route_id, None);
        assert_eq!(listed[1].note, sql_like_note);

        // Verify Hrana v2 JSON shapes recorded by the mock server.
        let batches = captured.lock().expect("captured lock").clone();
        assert_eq!(batches.len(), 5);
        for batch in &batches {
            let last = batch["requests"].as_array().unwrap().last().unwrap();
            assert_eq!(last["type"], "close");
        }
        assert_eq!(
            batches[1]["requests"][0]["stmt"]["args"][1],
            json!({ "type": "null" })
        );
        assert_eq!(
            batches[1]["requests"][0]["stmt"]["args"][2],
            json!({ "type": "null" })
        );
        assert_eq!(
            batches[4]["requests"][1]["stmt"]["args"][0],
            json!({ "type": "integer", "value": "10" })
        );

        // Verify HTTP 401 returns DbError::Remote without leaking token.
        let bad_token_err = ReportStore::open_turso(&base_url, "wrong-token")
            .await
            .err()
            .expect("wrong token must fail");
        match bad_token_err {
            DbError::Remote(msg) => {
                assert!(msg.contains("401"), "expected 401 in {msg}");
                assert!(!msg.contains("wrong-token"));
            }
            other => panic!("expected DbError::Remote, got {other:?}"),
        }

        // Verify Turso JSON error result returns DbError::Remote with remote message.
        let sql_err = ReportStore::open_turso(&format!("{base_url}/err"), "test-secret-token")
            .await
            .err()
            .expect("remote SQL error must fail");
        match sql_err {
            DbError::Remote(msg) => assert!(
                msg.contains("table mistake_reports missing"),
                "unexpected error message: {msg}"
            ),
            other => panic!("expected DbError::Remote, got {other:?}"),
        }

        server.abort();
    }
}
