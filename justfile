# sky-karen tasks. Run `just` to list them.
#
# Dev credentials load automatically from `.env` in this directory when present.
# Recipes ending in `-prd` decrypt `.env.prd.enc` with sops instead.

set dotenv-load
set shell := ["bash", "-euo", "pipefail", "-c"]

# Default New York region: 5° × 5°, so 1 states credit per snapshot.
nyc := "38,-77,43,-72"

# List recipes
default:
    @just --list --unsorted

# ---- Build -----------------------------------------------------------------

# Compile a debug build
build:
    cargo build

# Compile an optimized build
release:
    cargo build --release

# Type-check everything, including tests
check:
    cargo check --all-targets

# Format the code
fmt:
    cargo fmt

# Build API docs into target/doc
doc:
    cargo doc --no-deps

# ---- Quality ---------------------------------------------------------------

# Fail if the code is not formatted
fmt-check:
    cargo fmt --check

# Clippy, with warnings as errors
lint:
    cargo clippy --all-targets -- -D warnings

# Offline tests: unit, property and mocked HTTP. Spends no credits.
test *args:
    cargo test {{ args }}

# Live OpenSky checks. Spends ~1 states and up to 8 tracks credits.
test-live:
    @just _require-credentials
    cargo test --test opensky_live -- --ignored

# Offline tests, then live tests
test-all: test test-live

# Everything CI should run: format, lint, offline tests
ci: fmt-check lint test

# Mutation testing: shows which injected bugs the tests miss (slow)
mutants *args:
    command -v cargo-mutants >/dev/null || cargo install --locked cargo-mutants
    cargo mutants {{ args }}

# ---- Run with dev credentials (.env) -----------------------------------------

# Run the CLI with arbitrary arguments, e.g. `just run --help`
run *args:
    cargo run -q -- {{ args }}

# Aircraft in a region (default: New York, 1 credit). Extra args: --limit N, --at T
snapshot bbox=nyc *args:
    @just _require-credentials
    cargo run -q -- opensky snapshot --bbox={{ bbox }} {{ args }}

# Aircraft worldwide (4 credits). Extra args: --limit N, --at T
snapshot-global *args:
    @just _require-credentials
    cargo run -q -- opensky snapshot --global {{ args }}

# An aircraft's path on its current flight (4 credits)
track icao24:
    @just _require-credentials
    cargo run -q -- opensky track {{ icao24 }}

# ---- Production credentials (sops) -----------------------------------------

# Run the CLI with credentials decrypted from .env.prd.enc (never written to disk)
run-prd *args:
    set -a; source <(sops --decrypt --input-type dotenv --output-type dotenv .env.prd.enc); set +a; \
    cargo run -q -- {{ args }}

# Live OpenSky checks with production credentials
test-live-prd:
    set -a; source <(sops --decrypt --input-type dotenv --output-type dotenv .env.prd.enc); set +a; \
    cargo test --test opensky_live -- --ignored

# Decrypt .env.prd.enc to .env.prd (git-ignored) for editing
env-decrypt:
    umask 077 && sops --decrypt --input-type dotenv --output-type dotenv --output .env.prd .env.prd.enc

# Re-encrypt .env.prd into .env.prd.enc after editing
env-encrypt:
    sops --encrypt --filename-override .env.prd.enc --input-type dotenv --output-type dotenv --output .env.prd.enc .env.prd

# ---- Internal --------------------------------------------------------------

_require-credentials:
    @[ -n "${OPENSKY_CLIENT_ID:-}" ] && [ -n "${OPENSKY_CLIENT_SECRET:-}" ] || { echo "OpenSky credentials missing: add them to .env, or use the -prd recipes" >&2; exit 1; }
