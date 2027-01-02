use std::fmt;
use std::path::{Path, PathBuf};

pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT: u16 = 8080;
pub const DEFAULT_DB_PATH: &str = "./dipjkt.db";
pub const DEFAULT_ALLOWED_ORIGINS: &[&str] = &[
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub turso_url: Option<String>,
    pub turso_auth_token: Option<String>,
    pub static_dir: Option<PathBuf>,
    pub allowed_origins: Vec<String>,
    pub reports_admin_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    pub key: &'static str,
    pub message: String,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid configuration for {}: {}",
            self.key, self.message
        )
    }
}

impl std::error::Error for ConfigError {}

impl AppConfig {
    /// Load configuration from process environment variables with safe local defaults.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Load configuration using an injectable lookup function (useful for unit tests).
    pub fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let host = non_empty(lookup("HOST")).unwrap_or_else(|| DEFAULT_HOST.to_string());

        let port = match non_empty(lookup("PORT")) {
            Some(raw) => raw.parse::<u16>().map_err(|_| ConfigError {
                key: "PORT",
                message: format!("expected an integer between 0 and 65535, got '{raw}'"),
            })?,
            None => DEFAULT_PORT,
        };

        let data_dir = match non_empty(lookup("DATA_DIR")) {
            Some(raw) => PathBuf::from(raw),
            None => auto_detect_data_dir(),
        };

        let db_path = non_empty(lookup("DB_PATH"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_DB_PATH));

        let static_dir = match lookup("STATIC_DIR") {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(PathBuf::from(trimmed))
                }
            }
            None => auto_detect_static_dir(),
        };

        let allowed_origins = match non_empty(lookup("ALLOWED_ORIGINS")) {
            Some(raw) => {
                let parsed: Vec<String> = raw
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                if parsed.is_empty() {
                    default_allowed_origins()
                } else {
                    parsed
                }
            }
            None => default_allowed_origins(),
        };

        let turso_url = non_empty(lookup("TURSO_DATABASE_URL"));
        let turso_auth_token = non_empty(lookup("TURSO_AUTH_TOKEN"));
        match (&turso_url, &turso_auth_token) {
            (Some(_), None) => {
                return Err(ConfigError {
                    key: "TURSO_AUTH_TOKEN",
                    message: "must be set when TURSO_DATABASE_URL is configured".to_string(),
                });
            }
            (None, Some(_)) => {
                return Err(ConfigError {
                    key: "TURSO_DATABASE_URL",
                    message: "must be set when TURSO_AUTH_TOKEN is configured".to_string(),
                });
            }
            _ => {}
        }

        let reports_admin_token = non_empty(lookup("REPORTS_ADMIN_TOKEN"));

        Ok(Self {
            host,
            port,
            data_dir,
            db_path,
            turso_url,
            turso_auth_token,
            static_dir,
            allowed_origins,
            reports_admin_token,
        })
    }

    pub fn storage_mode(&self) -> &'static str {
        if self.turso_url.is_some() && self.turso_auth_token.is_some() {
            "turso"
        } else {
            "sqlite"
        }
    }

    pub fn bind_addr(&self) -> String {
        if self.host.contains(':') && !self.host.starts_with('[') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn default_allowed_origins() -> Vec<String> {
    DEFAULT_ALLOWED_ORIGINS
        .iter()
        .map(|origin| (*origin).to_string())
        .collect()
}

fn auto_detect_data_dir() -> PathBuf {
    let candidates = [Path::new("./data"), Path::new("../data")];
    for candidate in candidates {
        if candidate.join("transit_network.json").is_file() {
            return candidate.to_path_buf();
        }
    }
    for candidate in candidates {
        if candidate.is_dir() {
            return candidate.to_path_buf();
        }
    }
    PathBuf::from("./data")
}

fn auto_detect_static_dir() -> Option<PathBuf> {
    let candidate = Path::new("../dist");
    if candidate.join("index.html").is_file() {
        Some(candidate.to_path_buf())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn lookup_from(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn defaults_are_applied_when_env_is_empty() {
        let cfg = AppConfig::from_lookup(lookup_from(&[])).expect("default config should succeed");
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.db_path, PathBuf::from("./dipjkt.db"));
        assert_eq!(cfg.turso_url, None);
        assert_eq!(cfg.turso_auth_token, None);
        assert_eq!(cfg.reports_admin_token, None);
        assert_eq!(cfg.storage_mode(), "sqlite");
        assert_eq!(cfg.allowed_origins.len(), 4);
        assert!(cfg
            .allowed_origins
            .contains(&"http://localhost:5173".to_string()));
        assert_eq!(cfg.bind_addr(), "127.0.0.1:8080");
    }

    #[test]
    fn custom_env_values_override_defaults() {
        let cfg = AppConfig::from_lookup(lookup_from(&[
            ("HOST", "0.0.0.0"),
            ("PORT", "18080"),
            ("DATA_DIR", "custom/data"),
            ("DB_PATH", "tmp/test.db"),
            ("STATIC_DIR", "custom/dist"),
            (
                "ALLOWED_ORIGINS",
                " https://dipjkt.id , http://localhost:3000 , ",
            ),
        ]))
        .expect("custom config should succeed");

        assert_eq!(cfg.host, "0.0.0.0");
        assert_eq!(cfg.port, 18080);
        assert_eq!(cfg.data_dir, PathBuf::from("custom/data"));
        assert_eq!(cfg.db_path, PathBuf::from("tmp/test.db"));
        assert_eq!(cfg.static_dir, Some(PathBuf::from("custom/dist")));
        assert_eq!(
            cfg.allowed_origins,
            vec![
                "https://dipjkt.id".to_string(),
                "http://localhost:3000".to_string()
            ]
        );
    }

    #[test]
    fn empty_static_dir_disables_auto_detect() {
        let cfg = AppConfig::from_lookup(lookup_from(&[("STATIC_DIR", "   ")]))
            .expect("empty STATIC_DIR should disable static serving");
        assert_eq!(cfg.static_dir, None);
    }

    #[test]
    fn invalid_port_returns_error() {
        let err = AppConfig::from_lookup(lookup_from(&[("PORT", "not-a-port")]))
            .expect_err("invalid port must fail");
        assert_eq!(err.key, "PORT");
    }

    #[test]
    fn ipv6_host_is_bracketed_in_bind_addr() {
        let cfg = AppConfig::from_lookup(lookup_from(&[("HOST", "::1"), ("PORT", "9090")]))
            .expect("ipv6 config should succeed");
        assert_eq!(cfg.bind_addr(), "[::1]:9090");
    }

    #[test]
    fn turso_both_vars_enable_turso_storage_mode() {
        let cfg = AppConfig::from_lookup(lookup_from(&[
            ("TURSO_DATABASE_URL", "  libsql://dipjkt-prod.turso.io  "),
            ("TURSO_AUTH_TOKEN", "  secret-token  "),
        ]))
        .expect("both Turso vars should succeed");
        assert_eq!(
            cfg.turso_url.as_deref(),
            Some("libsql://dipjkt-prod.turso.io")
        );
        assert_eq!(cfg.turso_auth_token.as_deref(), Some("secret-token"));
        assert_eq!(cfg.storage_mode(), "turso");
    }

    #[test]
    fn turso_partial_configuration_returns_error() {
        let missing_token = AppConfig::from_lookup(lookup_from(&[(
            "TURSO_DATABASE_URL",
            "libsql://dipjkt-prod.turso.io",
        )]))
        .expect_err("URL without token must fail");
        assert_eq!(missing_token.key, "TURSO_AUTH_TOKEN");

        let missing_url =
            AppConfig::from_lookup(lookup_from(&[("TURSO_AUTH_TOKEN", "secret-token")]))
                .expect_err("token without URL must fail");
        assert_eq!(missing_url.key, "TURSO_DATABASE_URL");
    }

    #[test]
    fn turso_whitespace_only_values_fall_back_to_sqlite() {
        let cfg = AppConfig::from_lookup(lookup_from(&[
            ("TURSO_DATABASE_URL", "   "),
            ("TURSO_AUTH_TOKEN", "\t\n"),
        ]))
        .expect("whitespace-only Turso vars should be ignored");
        assert_eq!(cfg.turso_url, None);
        assert_eq!(cfg.turso_auth_token, None);
        assert_eq!(cfg.storage_mode(), "sqlite");
    }

    #[test]
    fn reports_admin_token_is_trimmed_and_ignores_blank() {
        let cfg = AppConfig::from_lookup(lookup_from(&[(
            "REPORTS_ADMIN_TOKEN",
            "  super-secret-admin-token  ",
        )]))
        .expect("admin token config should succeed");
        assert_eq!(
            cfg.reports_admin_token.as_deref(),
            Some("super-secret-admin-token")
        );

        let blank = AppConfig::from_lookup(lookup_from(&[("REPORTS_ADMIN_TOKEN", "  \t\n ")]))
            .expect("blank admin token config should succeed");
        assert_eq!(blank.reports_admin_token, None);
    }
}
