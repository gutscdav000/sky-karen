//! sky-karen server entry point.
//!
//! Startup is config → setup → serve: the environment is read once into
//! [`Config`], and [`setup()`] builds the dependencies from it. Startup fails
//! before anything is constructed if required configuration is missing.
//! The HTTP server then runs until Ctrl-C or SIGTERM, and finishes the
//! requests in flight before it exits. The live polling loop runs while the
//! server runs and stops with it.

mod config;
mod setup;

use std::process::ExitCode;

use config::Config;
use setup::setup;
use sky_karen::api;

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            let mut source = error.source();
            while let Some(cause) = source {
                eprintln!("  caused by: {cause}");
                source = cause.source();
            }
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let app = setup(Config::from_env()?)?;
    tracing::info!(
        opensky = ?app.opensky,
        adsblol = ?app.adsblol,
        live = ?app.live,
        "configuration loaded and dependencies built",
    );
    let listener = tokio::net::TcpListener::bind(app.http_bind_addr)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", app.http_bind_addr))?;
    tracing::warn!(address = %listener.local_addr()?, "HTTP server listening");
    // Poll OpenSky only while the server can answer; viewers drive the polls.
    let polling = app.live.spawn();
    let served = api::serve(listener, app.router, api::shutdown_signal()).await;
    polling.abort();
    if let Some(telemetry) = app.telemetry {
        // Sends the spans still queued; blocking, so off the async workers.
        tokio::task::spawn_blocking(move || telemetry.shutdown()).await?;
    }
    served?;
    tracing::info!("HTTP server stopped");
    Ok(())
}
