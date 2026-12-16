//! sky-karen command-line interface.
//!
//! Startup is config → setup → run: the environment is read once into
//! [`Config`], [`setup`] builds the dependencies from it, and the chosen
//! command runs against the resulting [`App`].

mod cli;

use std::io;
use std::process::ExitCode;

use clap::Parser;
use cli::Cli;
use sky_karen::{Config, setup};

#[tokio::main]
async fn main() -> ExitCode {
    match run(Cli::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        // The reader went away (e.g. piped into `head`): not an error.
        Err(error)
            if error
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::BrokenPipe) =>
        {
            ExitCode::SUCCESS
        }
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

async fn run(cli: Cli) -> Result<(), Box<dyn std::error::Error>> {
    let app = setup(Config::from_env()?)?;
    cli.run(&app).await
}
