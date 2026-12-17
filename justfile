# sky-karen tasks. Run `just` to list them.
#
# Each project keeps its own recipes in its folder. Call them as
# `just server <recipe>`, or run `just` inside that folder.

set shell := ["bash", "-euo", "pipefail", "-c"]

# Rust backend: server/justfile
mod server

# List recipes
default:
    @just --list --unsorted --list-submodules

# End-to-end run with no live credits: OpenSky stub, server, client preview, Playwright (needs Chrome)
e2e:
    cd client && npm run test:e2e

# Everything CI should run, for every project
ci:
    just server::ci
