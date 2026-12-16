# sky-karen tasks. Run `just` to list them.
#
# Dev credentials load automatically from `.env` in this directory when present.
# Recipes ending in `-prd` decrypt `.env.prd.enc` with sops instead.

set dotenv-load
set shell := ["bash", "-euo", "pipefail", "-c"]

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

# Everything CI should run: format, lint, offline tests, sops script tests
ci: fmt-check lint test test-sops

# Mutation testing: shows which injected bugs the tests miss (slow)
mutants *args:
    command -v cargo-mutants >/dev/null || cargo install --locked cargo-mutants
    cargo mutants {{ args }}

# ---- Run ---------------------------------------------------------------------

# Run the server with dev credentials from .env
run:
    @just _require-credentials
    cargo run -q

# ---- Encrypted environments (sops) -----------------------------------------

# Run the server with credentials from .env.prd.enc (decrypted in memory only)
run-prd:
    scripts/sops-exec.sh prd cargo run -q

# Live OpenSky checks with credentials from .env.prd.enc
test-live-prd:
    scripts/sops-exec.sh prd cargo test --test opensky_live -- --ignored

# Decrypt .env.<env>.enc into git-ignored .env.<env>
env-decrypt env="prd":
    scripts/sops-decrypt.sh {{ env }}

# Encrypt .env.<env> into committable .env.<env>.enc
env-encrypt env="prd":
    scripts/sops-encrypt.sh {{ env }}

# Tests for the sops scripts (needs sops and age-keygen)
test-sops:
    bash scripts/sops-decrypt.test.sh
    bash scripts/sops-roundtrip.test.sh

# ---- Internal --------------------------------------------------------------

_require-credentials:
    @[ -n "${OPENSKY_CLIENT_ID:-}" ] && [ -n "${OPENSKY_CLIENT_SECRET:-}" ] || { echo "OpenSky credentials missing: add them to .env, or use the -prd recipes" >&2; exit 1; }
