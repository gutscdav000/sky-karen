//! sky-karen server entry point.
//!
//! Startup is config → setup → serve: the environment is read once into
//! [`Config`], and [`setup`] builds the dependencies from it. Startup fails
//! before anything is constructed if required configuration is missing.
//! The server itself is not implemented yet.

use std::process::ExitCode;

use sky_karen::{Config, setup};

fn main() -> ExitCode {
    match run() {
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

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let _app = setup(Config::from_env()?)?;
    tracing::info!("configuration loaded and dependencies built; no server to start yet");
    Ok(())
}
