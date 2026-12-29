use std::process::ExitCode;

use dipjkt_backend::config::AppConfig;
use dipjkt_backend::{build_app, AppState};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> ExitCode {
    init_tracing();

    if let Err(err) = run().await {
        tracing::error!(error = %err, "DipJKT backend failed");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("dipjkt_backend=info,tower_http=info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let config = AppConfig::from_env()?;
    let storage = config.storage_mode();
    let state = AppState::from_config_async(&config).await?;
    let bind_addr = config.bind_addr();

    if storage == "sqlite" && config.db_path.starts_with("/tmp") {
        tracing::warn!(
            db_path = %config.db_path.display(),
            "using ephemeral SQLite storage under /tmp; configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for persistent reports"
        );
    }

    tracing::info!(
        addr = %bind_addr,
        storage = %storage,
        data_dir = %config.data_dir.display(),
        db_path = %config.db_path.display(),
        static_dir = ?config.static_dir,
        stops = state.network.stops().len(),
        lines = state.network.lines().len(),
        places = state.places.places().len(),
        "starting DipJKT Rust Axum backend"
    );

    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind(&bind_addr).await?;
    tracing::info!(local_addr = %listener.local_addr()?, "listening for HTTP traffic");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    tracing::info!("DipJKT backend shut down cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(err) = tokio::signal::ctrl_c().await {
            tracing::warn!(error = %err, "failed to install Ctrl+C handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to install SIGTERM handler");
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
