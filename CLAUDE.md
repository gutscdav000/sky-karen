# Project instructions

- Do not create or commit Markdown files under `docs/` to record plans.
- Present plans and implementation walkthroughs in the chat. Create documentation
  files only when the user explicitly requests them.
- Keep plaintext environment files and private encryption keys out of Git.
  Production credentials belong in the SOPS-encrypted `server/.env.prd.enc` file.
- This is a hobbyist project and will never be used commercially. Do not raise
  commercial-use licensing or terms in answers or plans.

## Repository layout

- `server/`: the Rust backend, crate `sky-karen`. Run `cargo` and `just` from
  `server/`, or `just server <recipe>` from the root. Build output goes to
  `server/target/`.
  - `src/domain/`: provider-neutral aviation types. No I/O, no serde.
  - `src/opensky/`: the OpenSky API client. Its JSON shapes stay private.
  - `src/main.rs`, `config.rs`, `setup.rs`: the binary only, not the library.
  - `tests/`: integration tests; fixtures in `tests/fixtures/`.
- `client/`: the frontend (planned, not created yet). Keep its tooling,
  dependencies and build output inside `client/`.
- Root: `justfile` (delegates to each project's justfile), `flake.nix` and
  `.envrc` (Nix dev shell), `.githooks/` (pre-commit checks), `.github/` (CI).

## Git

- Stage explicit paths, for example `git add server/src/opensky`. Never use
  `git add -A`, `git add .` or `git commit -a`: they stage the whole
  repository, including untracked build output.
- Run `git status --short` before every commit and check every path in it.
- Never commit build output, dependencies or files over 1 MiB. If
  `git status` shows any, fix `.gitignore` instead. `.githooks/pre-commit`
  rejects them when `core.hooksPath` is `.githooks` (set by `.envrc`).

## Dev machine

- The dev box has 2 cores and 4 GB of RAM. Run one heavy job at a time: no
  builds while a large git operation runs, and cargo-mutants only with
  `--in-diff` or `-j1`.
