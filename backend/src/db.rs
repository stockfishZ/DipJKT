use std::collections::hash_map::RandomState;
use std::collections::BTreeMap;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::config::AppConfig;
use crate::data::KecamatanData;
use crate::models::{
    KecamatanWeatherConsensus, MistakeCategory, MistakeReport, ReportCreateRequest,
    ReportedWeatherCondition, WeatherVoteCounts, WEATHER_VOTE_MIN_QUORUM, WEATHER_VOTE_TTL_MS,
    WEATHER_VOTE_WINDOW_MINUTES,
};
use crate::router::{iso_utc_from_unix_ms, now_iso_utc};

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

const CREATE_WEATHER_VOTES_TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS weather_votes (
    kecamatan_id TEXT NOT NULL,
    voter_hash TEXT NOT NULL,
    accurate INTEGER NOT NULL CHECK (accurate IN (0, 1)),
    reported_condition TEXT NOT NULL CHECK (reported_condition IN ('dry', 'light_rain', 'heavy_rain', 'thunderstorm')),
    predicted_condition TEXT,
    created_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (kecamatan_id, voter_hash)
)";

const CREATE_WEATHER_VOTES_ACTIVE_IDX_SQL: &str =
    "CREATE INDEX IF NOT EXISTS idx_weather_votes_active
    ON weather_votes (kecamatan_id, expires_at_ms DESC)";

const CREATE_WEATHER_VOTES_EXPIRES_IDX_SQL: &str =
    "CREATE INDEX IF NOT EXISTS idx_weather_votes_expires
    ON weather_votes (expires_at_ms)";

const PRUNE_EXPIRED_WEATHER_VOTES_SQL: &str = "DELETE FROM weather_votes WHERE expires_at_ms <= ?";

const UPSERT_WEATHER_VOTE_SQL: &str =
    "INSERT INTO weather_votes (kecamatan_id, voter_hash, accurate, reported_condition, predicted_condition, created_at, expires_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kecamatan_id, voter_hash) DO UPDATE SET
         accurate = excluded.accurate,
         reported_condition = excluded.reported_condition,
         predicted_condition = excluded.predicted_condition,
         created_at = excluded.created_at,
         expires_at_ms = excluded.expires_at_ms";

const DELETE_WEATHER_VOTE_SQL: &str =
    "DELETE FROM weather_votes WHERE kecamatan_id = ? AND voter_hash = ?";

const SELECT_KECAMATAN_WEATHER_VOTES_SQL: &str =
    "SELECT reported_condition, expires_at_ms FROM weather_votes WHERE kecamatan_id = ? AND expires_at_ms > ?";

const SELECT_ALL_ACTIVE_WEATHER_VOTES_SQL: &str =
    "SELECT kecamatan_id, reported_condition, expires_at_ms FROM weather_votes WHERE expires_at_ms > ?";

/// Throttle prune-on-read for `weather_votes` to at most once every 10 minutes.
pub const WEATHER_VOTE_READ_PRUNE_INTERVAL_MS: i64 = 10 * 60 * 1000;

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

#[derive(Debug, Clone)]
pub struct WeatherVoteUpsertInput {
    pub kecamatan_id: String,
    pub kecamatan_name: String,
    pub voter_hash: String,
    pub accurate: bool,
    pub reported_condition: ReportedWeatherCondition,
    pub predicted_condition: Option<String>,
    pub now_ms: i64,
}

#[derive(Clone)]
pub struct ReportStore {
    backend: ReportStoreBackend,
    last_weather_prune_ms: Arc<AtomicI64>,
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
             {CREATE_INDEX_SQL};
             {CREATE_WEATHER_VOTES_TABLE_SQL};
             {CREATE_WEATHER_VOTES_ACTIVE_IDX_SQL};
             {CREATE_WEATHER_VOTES_EXPIRES_IDX_SQL};"
        );
        conn.execute_batch(&schema_sql)?;

        Ok(Self {
            backend: ReportStoreBackend::Sqlite(Arc::new(Mutex::new(conn))),
            last_weather_prune_ms: Arc::new(AtomicI64::new(0)),
        })
    }

    /// Connect to Turso via its Hrana v2 HTTP pipeline API and run idempotent schema migrations.
    pub async fn open_turso(url: &str, auth_token: &str) -> Result<Self, DbError> {
        let client = TursoClient::new(url, auth_token)?;
        let requests = vec![
            build_execute_request(CREATE_TABLE_SQL, vec![]),
            build_execute_request(CREATE_INDEX_SQL, vec![]),
            build_execute_request(CREATE_WEATHER_VOTES_TABLE_SQL, vec![]),
            build_execute_request(CREATE_WEATHER_VOTES_ACTIVE_IDX_SQL, vec![]),
            build_execute_request(CREATE_WEATHER_VOTES_EXPIRES_IDX_SQL, vec![]),
            json!({ "type": "close" }),
        ];
        client.execute_pipeline(requests).await?;
        Ok(Self {
            backend: ReportStoreBackend::Turso(client),
            last_weather_prune_ms: Arc::new(AtomicI64::new(0)),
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

    /// Upsert a hashed device weather vote, prune expired rows in the same transaction/batch,
    /// and return `(expires_at_iso, updated_consensus)`.
    pub async fn upsert_weather_vote(
        &self,
        input: WeatherVoteUpsertInput,
    ) -> Result<(String, KecamatanWeatherConsensus), DbError> {
        let created_at = iso_utc_from_unix_ms(input.now_ms);
        let expires_at_ms = input.now_ms.saturating_add(WEATHER_VOTE_TTL_MS);
        let expires_at_iso = iso_utc_from_unix_ms(expires_at_ms);
        let accurate_int: i64 = if input.accurate { 1 } else { 0 };
        let kec_id_for_consensus = input.kecamatan_id.clone();
        let kec_name_for_consensus = input.kecamatan_name.clone();

        let rows: Vec<(String, i64)> = match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let mut guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    let tx = guard.transaction()?;
                    tx.execute(PRUNE_EXPIRED_WEATHER_VOTES_SQL, params![input.now_ms])?;
                    tx.execute(
                        UPSERT_WEATHER_VOTE_SQL,
                        params![
                            input.kecamatan_id,
                            input.voter_hash,
                            accurate_int,
                            input.reported_condition.as_str(),
                            input.predicted_condition,
                            created_at,
                            expires_at_ms,
                        ],
                    )?;
                    let collected = {
                        let mut stmt = tx.prepare(SELECT_KECAMATAN_WEATHER_VOTES_SQL)?;
                        let iter = stmt
                            .query_map(params![input.kecamatan_id, input.now_ms], |row| {
                                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                            })?;
                        let mut out = Vec::new();
                        for r in iter {
                            out.push(r?);
                        }
                        out
                    };
                    tx.commit()?;
                    Ok::<_, DbError>(collected)
                })
                .await
                .map_err(|err| DbError::Join(err.to_string()))??
            }
            ReportStoreBackend::Turso(client) => {
                let requests = vec![
                    build_execute_request(
                        PRUNE_EXPIRED_WEATHER_VOTES_SQL,
                        vec![hrana_integer(input.now_ms)],
                    ),
                    build_execute_request(
                        UPSERT_WEATHER_VOTE_SQL,
                        vec![
                            hrana_text(&input.kecamatan_id),
                            hrana_text(&input.voter_hash),
                            hrana_integer(accurate_int),
                            hrana_text(input.reported_condition.as_str()),
                            hrana_opt_text(input.predicted_condition.as_deref()),
                            hrana_text(&created_at),
                            hrana_integer(expires_at_ms),
                        ],
                    ),
                    build_execute_request(
                        SELECT_KECAMATAN_WEATHER_VOTES_SQL,
                        vec![hrana_text(&input.kecamatan_id), hrana_integer(input.now_ms)],
                    ),
                    json!({ "type": "close" }),
                ];
                let results = client.execute_pipeline(requests).await?;
                parse_vote_rows(&results[2], 2)?
            }
        };

        self.last_weather_prune_ms
            .store(input.now_ms, Ordering::Relaxed);
        let consensus =
            compute_kecamatan_consensus(&kec_id_for_consensus, &kec_name_for_consensus, &rows);
        Ok((expires_at_iso, consensus))
    }

    /// Delete a caller's active vote for a kecamatan (Undo), prune expired rows in the same
    /// transaction/batch, and return updated consensus.
    pub async fn withdraw_weather_vote(
        &self,
        kecamatan_id: &str,
        kecamatan_name: &str,
        voter_hash: &str,
        now_ms: i64,
    ) -> Result<KecamatanWeatherConsensus, DbError> {
        let kec_id = kecamatan_id.to_string();
        let kec_id_turso = kec_id.clone();
        let voter_hash = voter_hash.to_string();

        let rows: Vec<(String, i64)> = match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let mut guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    let tx = guard.transaction()?;
                    tx.execute(PRUNE_EXPIRED_WEATHER_VOTES_SQL, params![now_ms])?;
                    tx.execute(DELETE_WEATHER_VOTE_SQL, params![kec_id, voter_hash])?;
                    let collected = {
                        let mut stmt = tx.prepare(SELECT_KECAMATAN_WEATHER_VOTES_SQL)?;
                        let iter = stmt.query_map(params![kec_id, now_ms], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                        })?;
                        let mut out = Vec::new();
                        for r in iter {
                            out.push(r?);
                        }
                        out
                    };
                    tx.commit()?;
                    Ok::<_, DbError>(collected)
                })
                .await
                .map_err(|err| DbError::Join(err.to_string()))??
            }
            ReportStoreBackend::Turso(client) => {
                let requests = vec![
                    build_execute_request(
                        PRUNE_EXPIRED_WEATHER_VOTES_SQL,
                        vec![hrana_integer(now_ms)],
                    ),
                    build_execute_request(
                        DELETE_WEATHER_VOTE_SQL,
                        vec![hrana_text(&kec_id_turso), hrana_text(&voter_hash)],
                    ),
                    build_execute_request(
                        SELECT_KECAMATAN_WEATHER_VOTES_SQL,
                        vec![hrana_text(&kec_id_turso), hrana_integer(now_ms)],
                    ),
                    json!({ "type": "close" }),
                ];
                let results = client.execute_pipeline(requests).await?;
                parse_vote_rows(&results[2], 2)?
            }
        };

        self.last_weather_prune_ms.store(now_ms, Ordering::Relaxed);
        Ok(compute_kecamatan_consensus(
            kecamatan_id,
            kecamatan_name,
            &rows,
        ))
    }

    /// Aggregate active community weather votes across all mainland DKI kecamatan.
    /// Throttles expired-row DELETE pruning to at most once every 10 minutes via `AtomicI64`.
    pub async fn list_active_weather_consensus(
        &self,
        kecamatan: &KecamatanData,
        now_ms: i64,
    ) -> Result<BTreeMap<String, KecamatanWeatherConsensus>, DbError> {
        let last_prune = self.last_weather_prune_ms.load(Ordering::Relaxed);
        let should_prune = last_prune == 0
            || now_ms.saturating_sub(last_prune) >= WEATHER_VOTE_READ_PRUNE_INTERVAL_MS;

        let raw_rows: Vec<(String, String, i64)> = match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    if should_prune {
                        guard.execute(PRUNE_EXPIRED_WEATHER_VOTES_SQL, params![now_ms])?;
                    }
                    let mut stmt = guard.prepare(SELECT_ALL_ACTIVE_WEATHER_VOTES_SQL)?;
                    let iter = stmt.query_map(params![now_ms], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    })?;
                    let mut out = Vec::new();
                    for r in iter {
                        out.push(r?);
                    }
                    Ok::<_, DbError>(out)
                })
                .await
                .map_err(|err| DbError::Join(err.to_string()))??
            }
            ReportStoreBackend::Turso(client) => {
                let mut requests = Vec::with_capacity(if should_prune { 3 } else { 2 });
                if should_prune {
                    requests.push(build_execute_request(
                        PRUNE_EXPIRED_WEATHER_VOTES_SQL,
                        vec![hrana_integer(now_ms)],
                    ));
                }
                let select_idx = requests.len();
                requests.push(build_execute_request(
                    SELECT_ALL_ACTIVE_WEATHER_VOTES_SQL,
                    vec![hrana_integer(now_ms)],
                ));
                requests.push(json!({ "type": "close" }));
                let results = client.execute_pipeline(requests).await?;
                let rows = pipeline_rows(&results[select_idx], select_idx)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let cells = row.as_array().ok_or_else(|| {
                        DbError::InvalidData("expected row array in Turso result".to_string())
                    })?;
                    if cells.len() < 3 {
                        return Err(DbError::InvalidData(format!(
                            "expected at least 3 columns in weather_votes row, got {}",
                            cells.len()
                        )));
                    }
                    let kec_id = decode_text_cell(&cells[0], "kecamatan_id")?;
                    let cond = decode_text_cell(&cells[1], "reported_condition")?;
                    let exp = decode_i64_cell(&cells[2], "expires_at_ms")?;
                    out.push((kec_id, cond, exp));
                }
                out
            }
        };

        if should_prune {
            self.last_weather_prune_ms.store(now_ms, Ordering::Relaxed);
        }

        let mut grouped: BTreeMap<String, Vec<(String, i64)>> = BTreeMap::new();
        for (kec_id, cond, exp) in raw_rows {
            grouped.entry(kec_id).or_default().push((cond, exp));
        }

        let mut result = BTreeMap::new();
        for (kec_id, rows) in grouped {
            let Some(entry) = kecamatan.get_mainland(&kec_id) else {
                continue;
            };
            let consensus = compute_kecamatan_consensus(&entry.id, &entry.name, &rows);
            if consensus.total_votes > 0 {
                result.insert(entry.id.clone(), consensus);
            }
        }
        Ok(result)
    }

    #[cfg(test)]
    pub(crate) fn last_weather_prune_ms(&self) -> i64 {
        self.last_weather_prune_ms.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(crate) async fn count_weather_vote_rows(&self) -> Result<u64, DbError> {
        match &self.backend {
            ReportStoreBackend::Sqlite(conn) => {
                let conn = Arc::clone(conn);
                tokio::task::spawn_blocking(move || {
                    let guard = conn.lock().map_err(|_| DbError::LockPoisoned)?;
                    let total: i64 =
                        guard.query_row("SELECT COUNT(*) FROM weather_votes", [], |row| {
                            row.get(0)
                        })?;
                    Ok(u64::try_from(total).unwrap_or(0))
                })
                .await
                .map_err(|err| DbError::Join(err.to_string()))?
            }
            ReportStoreBackend::Turso(client) => {
                let requests = vec![
                    build_execute_request("SELECT COUNT(*) FROM weather_votes", vec![]),
                    json!({ "type": "close" }),
                ];
                let results = client.execute_pipeline(requests).await?;
                parse_count_from_result(&results[0], 0)
            }
        }
    }
}

/// Pure consensus aggregation for active votes of one kecamatan.
/// Requires `>= 3` distinct votes AND `leadingVotes / totalVotes >= 0.6` (exact integer check).
pub fn compute_kecamatan_consensus(
    kecamatan_id: &str,
    kecamatan_name: &str,
    rows: &[(String, i64)],
) -> KecamatanWeatherConsensus {
    let mut counts = WeatherVoteCounts::default();
    let mut total_votes: u32 = 0;
    let mut max_expires_ms: Option<i64> = None;

    for (cond_raw, expires_ms) in rows {
        let Some(cond) = ReportedWeatherCondition::parse_wire(cond_raw) else {
            continue;
        };
        match cond {
            ReportedWeatherCondition::Dry => counts.dry += 1,
            ReportedWeatherCondition::LightRain => counts.light_rain += 1,
            ReportedWeatherCondition::HeavyRain => counts.heavy_rain += 1,
            ReportedWeatherCondition::Thunderstorm => counts.thunderstorm += 1,
        }
        total_votes += 1;
        max_expires_ms = Some(match max_expires_ms {
            Some(prev) => prev.max(*expires_ms),
            None => *expires_ms,
        });
    }

    let buckets = [
        (ReportedWeatherCondition::Dry, counts.dry),
        (ReportedWeatherCondition::LightRain, counts.light_rain),
        (ReportedWeatherCondition::HeavyRain, counts.heavy_rain),
        (ReportedWeatherCondition::Thunderstorm, counts.thunderstorm),
    ];
    let leading_votes = buckets.iter().map(|(_, c)| *c).max().unwrap_or(0);
    let tied_leaders = if leading_votes > 0 {
        buckets.iter().filter(|(_, c)| *c == leading_votes).count()
    } else {
        0
    };
    let leading_condition = if leading_votes > 0 && tied_leaders == 1 {
        buckets
            .iter()
            .find(|(_, c)| *c == leading_votes)
            .map(|(cond, _)| *cond)
    } else {
        None
    };

    let quorum_met = leading_condition.is_some()
        && leading_votes >= WEATHER_VOTE_MIN_QUORUM
        && total_votes > 0
        && (leading_votes as u64) * 10 >= (total_votes as u64) * 6;

    KecamatanWeatherConsensus {
        kecamatan_id: kecamatan_id.to_string(),
        kecamatan_name: kecamatan_name.to_string(),
        total_votes,
        counts,
        leading_condition,
        leading_votes,
        quorum_met,
        override_applied: quorum_met,
        window_minutes: WEATHER_VOTE_WINDOW_MINUTES,
        expires_at: max_expires_ms.map(iso_utc_from_unix_ms),
    }
}

fn parse_vote_rows(result_entry: &Value, req_idx: usize) -> Result<Vec<(String, i64)>, DbError> {
    let rows = pipeline_rows(result_entry, req_idx)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let cells = row.as_array().ok_or_else(|| {
            DbError::InvalidData("expected row array in Turso result".to_string())
        })?;
        if cells.len() < 2 {
            return Err(DbError::InvalidData(format!(
                "expected at least 2 columns in weather_votes row, got {}",
                cells.len()
            )));
        }
        let cond = decode_text_cell(&cells[0], "reported_condition")?;
        let exp = decode_i64_cell(&cells[1], "expires_at_ms")?;
        out.push((cond, exp));
    }
    Ok(out)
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
                { "type": "ok", "response": { "type": "execute", "result": { "cols": [], "rows": [] } } },
                { "type": "ok", "response": { "type": "execute", "result": { "cols": [], "rows": [] } } },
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

        // Verify weather_votes upsert + quorum + withdraw + expiry prune work over Turso Hrana v2.
        let base_ms: i64 = 1_767_346_467_000;
        let (_, c1) = store
            .upsert_weather_vote(WeatherVoteUpsertInput {
                kecamatan_id: "jakpus-kemayoran".to_string(),
                kecamatan_name: "Kemayoran".to_string(),
                voter_hash: "h1".to_string(),
                accurate: false,
                reported_condition: ReportedWeatherCondition::HeavyRain,
                predicted_condition: Some("Cloudy".to_string()),
                now_ms: base_ms,
            })
            .await
            .expect("turso vote 1");
        assert_eq!(c1.total_votes, 1);
        assert!(!c1.quorum_met);

        let (_, c2) = store
            .upsert_weather_vote(WeatherVoteUpsertInput {
                kecamatan_id: "jakpus-kemayoran".to_string(),
                kecamatan_name: "Kemayoran".to_string(),
                voter_hash: "h2".to_string(),
                accurate: false,
                reported_condition: ReportedWeatherCondition::HeavyRain,
                predicted_condition: None,
                now_ms: base_ms + 1000,
            })
            .await
            .expect("turso vote 2");
        assert_eq!(c2.total_votes, 2);
        assert!(!c2.quorum_met);

        let (_, c3) = store
            .upsert_weather_vote(WeatherVoteUpsertInput {
                kecamatan_id: "jakpus-kemayoran".to_string(),
                kecamatan_name: "Kemayoran".to_string(),
                voter_hash: "h3".to_string(),
                accurate: false,
                reported_condition: ReportedWeatherCondition::HeavyRain,
                predicted_condition: None,
                now_ms: base_ms + 2000,
            })
            .await
            .expect("turso vote 3");
        assert_eq!(c3.total_votes, 3);
        assert!(c3.quorum_met);
        assert!(c3.override_applied);
        assert_eq!(
            c3.leading_condition,
            Some(ReportedWeatherCondition::HeavyRain)
        );

        let cw = store
            .withdraw_weather_vote("jakpus-kemayoran", "Kemayoran", "h3", base_ms + 3000)
            .await
            .expect("turso withdraw");
        assert_eq!(cw.total_votes, 2);
        assert!(!cw.quorum_met);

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

    #[test]
    fn consensus_thresholds_handle_quorum_ratio_and_ties() {
        let two = vec![
            ("heavy_rain".to_string(), 1000),
            ("heavy_rain".to_string(), 1000),
        ];
        let c2 = compute_kecamatan_consensus("jaksel-jagakarsa", "Jagakarsa", &two);
        assert_eq!(c2.total_votes, 2);
        assert!(!c2.quorum_met);
        assert!(!c2.override_applied);
        assert_eq!(
            c2.leading_condition,
            Some(ReportedWeatherCondition::HeavyRain)
        );

        // 3/5 = 0.60 exact -> meets quorum
        let three_of_five = vec![
            ("heavy_rain".to_string(), 1000),
            ("heavy_rain".to_string(), 2000),
            ("heavy_rain".to_string(), 3000),
            ("dry".to_string(), 1500),
            ("light_rain".to_string(), 2500),
        ];
        let c35 = compute_kecamatan_consensus("jaksel-jagakarsa", "Jagakarsa", &three_of_five);
        assert_eq!(c35.total_votes, 5);
        assert_eq!(c35.leading_votes, 3);
        assert!(c35.quorum_met);
        assert!(c35.override_applied);
        assert_eq!(c35.expires_at, Some(iso_utc_from_unix_ms(3000)));

        // 3/6 = 0.50 tie -> fails quorum and leading_condition is None
        let tie = vec![
            ("heavy_rain".to_string(), 1000),
            ("heavy_rain".to_string(), 1000),
            ("heavy_rain".to_string(), 1000),
            ("dry".to_string(), 1000),
            ("dry".to_string(), 1000),
            ("dry".to_string(), 1000),
        ];
        let ctie = compute_kecamatan_consensus("jaksel-jagakarsa", "Jagakarsa", &tie);
        assert!(!ctie.quorum_met);
        assert_eq!(ctie.leading_condition, None);

        // 3/6 with no tie (3 heavy, 2 dry, 1 light) = 0.50 < 0.60 -> fails quorum
        let below_60 = vec![
            ("heavy_rain".to_string(), 1000),
            ("heavy_rain".to_string(), 1000),
            ("heavy_rain".to_string(), 1000),
            ("dry".to_string(), 1000),
            ("dry".to_string(), 1000),
            ("light_rain".to_string(), 1000),
        ];
        let cb60 = compute_kecamatan_consensus("jaksel-jagakarsa", "Jagakarsa", &below_60);
        assert!(!cb60.quorum_met);
        assert_eq!(
            cb60.leading_condition,
            Some(ReportedWeatherCondition::HeavyRain)
        );
    }

    #[tokio::test]
    async fn weather_votes_upsert_dedupe_withdraw_and_throttle_prune() {
        let store = ReportStore::init(":memory:").expect("memory db");
        let base_ms: i64 = 1_767_346_467_000;

        // Same voter updating replaces instead of stacking
        store
            .upsert_weather_vote(WeatherVoteUpsertInput {
                kecamatan_id: "jaksel-jagakarsa".to_string(),
                kecamatan_name: "Jagakarsa".to_string(),
                voter_hash: "voter-a".to_string(),
                accurate: false,
                reported_condition: ReportedWeatherCondition::Dry,
                predicted_condition: None,
                now_ms: base_ms,
            })
            .await
            .expect("first vote");
        let (_, updated) = store
            .upsert_weather_vote(WeatherVoteUpsertInput {
                kecamatan_id: "jaksel-jagakarsa".to_string(),
                kecamatan_name: "Jagakarsa".to_string(),
                voter_hash: "voter-a".to_string(),
                accurate: false,
                reported_condition: ReportedWeatherCondition::Thunderstorm,
                predicted_condition: Some("Cloudy".to_string()),
                now_ms: base_ms + 5000,
            })
            .await
            .expect("replace vote");
        assert_eq!(updated.total_votes, 1);
        assert_eq!(updated.counts.dry, 0);
        assert_eq!(updated.counts.thunderstorm, 1);
        assert_eq!(store.count_weather_vote_rows().await.unwrap(), 1);

        // Read throttling: prune timestamp updates on write, stays unchanged for < 10 min, advances after >= 10 min
        let kec_data = KecamatanData::load_optional_from_dir(Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../data"
        )));
        let _ = store
            .list_active_weather_consensus(&kec_data, base_ms + 60_000)
            .await
            .expect("read within 10m");
        assert_eq!(store.last_weather_prune_ms(), base_ms + 5000);

        let after_ttl = base_ms + 5000 + WEATHER_VOTE_TTL_MS;
        let map = store
            .list_active_weather_consensus(&kec_data, after_ttl)
            .await
            .expect("read after TTL");
        assert!(map.is_empty());
        assert_eq!(store.last_weather_prune_ms(), after_ttl);
        assert_eq!(store.count_weather_vote_rows().await.unwrap(), 0);
    }
}
